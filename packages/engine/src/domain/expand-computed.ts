import {
  AccessError, ValidationError, type ComputedSearchOperator, type Domain, type DomainTerm, type FieldDef, type ResolvedModel,
} from '../contracts/index.js';
import { evaluateExpression, extractDependencies, parseExpression, type ExprNode, type ExprValue } from '../expr/index.js';

const OPERATORS: ReadonlySet<string> = new Set(['=', '!=', '<', '<=', '>', '>=', 'in', 'not in']);
const SCALAR_TYPES = new Set(['char', 'text', 'boolean', 'integer', 'float', 'selection']);
const EXPRESSION_LIMITS = { maxLength: 2_000, maxDepth: 24, maxTokens: 512, maxSteps: 2_000, maxCollectionSize: 256 };
const MAX_TERMS = 256;
const MAX_DEPTH = 24;
const MAX_REWRITES = 32;
const MAX_MEMBERS = 128;
const MAX_VALUES = 2_048;
const MAX_STRING = 4_096;

export function isComputedRuleScalar(field: FieldDef): boolean {
  return SCALAR_TYPES.has(field.type);
}

export function isComputedRuleValue(field: FieldDef, value: unknown): value is ExprValue {
  if (value === null) return true;
  switch (field.type) {
    case 'integer': return typeof value === 'number' && Number.isSafeInteger(value);
    case 'float': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'selection': return typeof value === 'string' && value.length <= MAX_STRING && !!field.selection?.some(([key]) => key === value);
    case 'char':
    case 'text': return typeof value === 'string' && value.length <= MAX_STRING;
    default: return false;
  }
}

export function validateComputedRuleOptions(model: string, name: string, field: FieldDef): void {
  const validate = (rules: unknown, inverse: boolean) => {
    if (rules === undefined) return;
    const label = `${inverse ? 'Inverse' : 'Search'} rule on '${model}.${name}'`;
    if (typeof field.computeExpr !== 'string' || !field.computeExpr.trim() || !isComputedRuleScalar(field)
      || field.companyDependent || (inverse ? field.readonly : field.store)) {
      throw new ValidationError(`${label} requires a compatible NX-Expr computed scalar field`);
    }
    if (rules === null || typeof rules !== 'object' || Object.getPrototypeOf(rules) !== Object.prototype) {
      throw new ValidationError(`${label} requires a plain expression map`);
    }
    const entries = Object.entries(rules);
    if (entries.length === 0 || entries.length > (inverse ? 8 : OPERATORS.size)) {
      throw new ValidationError(`${label} has an invalid number of expressions`);
    }
    try {
      const dependencies = inverse ? new Set([...(field.depends ?? []), ...extractDependencies(field.computeExpr)]) : new Set<string>();
      const walk = (node: ExprNode): void => {
        switch (node.kind) {
          case 'literal': return;
          case 'array': node.values.forEach(walk); return;
          case 'unary': walk(node.value); return;
          case 'binary': walk(node.left); walk(node.right); return;
          case 'conditional': walk(node.test); walk(node.yes); walk(node.no); return;
          case 'path':
            if (node.parts.length === 1 && node.parts[0] === 'value') return;
            if (inverse && node.parts.length === 2 && node.parts[0] === 'record' && dependencies.has(node.parts[1])) return;
            break;
        }
        throw new Error(`Use only value${inverse ? ' and declared record dependencies' : ''}, with no helper calls`);
      };
      for (const [key, expression] of entries) {
        if ((inverse ? !/^[a-z][a-z0-9_]{0,62}$/.test(key) : !OPERATORS.has(key))
          || typeof expression !== 'string' || expression.length > EXPRESSION_LIMITS.maxLength) {
          throw new Error('Invalid expression mapping');
        }
        walk(parseExpression(expression, EXPRESSION_LIMITS));
      }
    } catch (error) {
      throw new ValidationError(`${label}: ${error instanceof Error ? error.message : 'Invalid NX-Expr'}`);
    }
  };
  validate(field.inverseExpr, true);
  validate(field.searchExpr, false);
}

export function evaluateComputedRule(expression: string, value: ExprValue, record?: ExprValue): ExprValue {
  try {
    return evaluateExpression(expression, { value, record }, EXPRESSION_LIMITS);
  } catch (error) {
    throw new ValidationError(`Computed field rule failed: ${error instanceof Error ? error.message : 'Invalid NX-Expr'}`);
  }
}

/** Apply only to a user's top-level domain, before SQL compilation. Rule domains skip this function. */
export async function expandComputedDomain(
  model: ResolvedModel, domain: Domain, getHidden: () => Promise<ReadonlySet<string>>,
): Promise<Domain> {
  if (!Array.isArray(domain) || !domain.some((term) => Array.isArray(term) && model.fields.get(term[0])?.searchExpr)) return domain;
  const hidden = await getHidden();
  const active = new Set<string>();
  let terms = 0, rewrites = 0, values = 0;
  const limit = () => new ValidationError('Computed search domain exceeds its expansion limits');

  const visit = (input: readonly unknown[], depth: number, generated: boolean, nested = false): DomainTerm[][] => {
    if (input.length > MAX_TERMS || (generated && input.length === 0)) throw limit();
    let pos = 0;
    const next = (level: number): DomainTerm[] => {
      if (++terms > MAX_TERMS || level > MAX_DEPTH) throw limit();
      const token = input[pos++];
      if (token === '!') return ['!', ...next(level + 1)];
      if (token === '&' || token === '|') return [token, ...next(level + 1), ...next(level + 1)];
      if (!Array.isArray(token) || token.length !== 3 || typeof token[0] !== 'string' || typeof token[1] !== 'string') {
        throw new ValidationError('Malformed computed search domain');
      }
      const [name, operator, value] = token as [string, string, unknown];
      const field = nested ? undefined : model.fields.get(name);
      const rule = field?.searchExpr;
      if (!nested && hidden.has(name.split('.')[0])) throw new AccessError('A field used by the computed search is restricted');
      if (generated || rule) {
        if (!field || field.companyDependent || field.delegated || field.related || field.translate
          || !isComputedRuleScalar(field) || (!rule && (field.compute || field.computeExpr))) {
          throw new ValidationError('Computed search rules must return local scalar field filters');
        }
        if (rule && field.depends?.some((dependency) => hidden.has(dependency))) {
          throw new AccessError('A field used by the computed search is restricted');
        }
        const membership = operator === 'in' || operator === 'not in';
        if (!OPERATORS.has(operator) || (membership
          ? !Array.isArray(value) || value.length > MAX_MEMBERS || !value.every((item: unknown) => isComputedRuleValue(field, item))
          : !isComputedRuleValue(field, value))) {
          throw new ValidationError('Invalid operator or value for computed search');
        }
      }
      if (operator === 'any' || operator === 'not any') {
        if (!Array.isArray(value)) throw new ValidationError('Relational filters require a domain');
        visit(value, level + 1, false, true);
      } else {
        if ((operator === 'in' || operator === 'not in') && Array.isArray(value) && value.length > MAX_MEMBERS) throw limit();
        values += Array.isArray(value) ? value.length : 1;
        if (values > MAX_VALUES) throw limit();
      }
      if (!rule) return [token as unknown as DomainTerm];
      if (++rewrites > MAX_REWRITES) throw limit();
      if (active.has(name)) throw new ValidationError(`Computed search cycle at '${model.name}.${name}'`);
      const key = operator as ComputedSearchOperator;
      if (!Object.hasOwn(rule, key)) throw new ValidationError(`Operator '${key}' has no computed search rule for '${name}'`);
      const result = evaluateComputedRule(rule[key]!, value as ExprValue);
      if (!Array.isArray(result)) throw new ValidationError('Computed search rule must return a domain');
      active.add(name);
      const parts = visit(result, level + 1, true);
      active.delete(name);
      // Fold implicit AND into one operand, including when substituted below NOT or OR.
      return [...Array<DomainTerm>(parts.length - 1).fill('&'), ...parts.flat()];
    };
    const parts: DomainTerm[][] = [];
    while (pos < input.length) parts.push(next(depth));
    return parts;
  };
  const expanded = visit(domain, 1, false).flat();
  // Implicit AND folding contributes prefix depth and terms. Check the final tree as SQL sees it.
  terms = 0;
  values = 0;
  visit(expanded, 1, false);
  return expanded;
}
