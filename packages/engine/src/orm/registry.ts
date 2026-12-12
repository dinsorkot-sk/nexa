import { EngineError, ValidationError, type FieldDef, type FieldType, type ModelDef, type Registry, type ResolvedModel } from '../contracts/index.js';
import { extractDependencies, isImpureHelper, parseExpression, type ExprNode } from '../expr/index.js';

import { validateComputedRuleOptions, isComputedRuleScalar } from '../domain/expand-computed.js';

export type ResolvedField = FieldDef & { name: string; model: string };

/** Fields every non-abstract model gets (Odoo "magic fields"). */
const MAGIC_FIELDS: Record<string, FieldDef> = {
  id: { type: 'integer', readonly: true, string: 'ID' },
  create_date: { type: 'datetime', readonly: true, string: 'Created on' },
  write_date: { type: 'datetime', readonly: true, string: 'Last Updated on' },
  create_uid: { type: 'integer', readonly: true, string: 'Created by' },
  write_uid: { type: 'integer', readonly: true, string: 'Last Updated by' },
};

/** decimal.precision name referenced by FieldDef.digits. */
export const PRECISION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.\-/]{0,63}$/;
const NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const FIELD_RE = /^[a-z][a-z0-9_]*$/;
export const COMPANY_VALUES_PREFIX = 'nx_company_value_';
const COMPANY_VALUE_TYPES = new Set<FieldType>([
  'char', 'text', 'html', 'integer', 'float', 'monetary', 'boolean', 'date', 'datetime', 'selection', 'many2one',
]);
const COMPANY_VALUE_SYSTEM_FIELDS = new Set(['name', 'display_name', 'active', 'company_id', 'parent_id', 'parent_path']);

/** Used before metadata is serialized as JSON, and again for persisted and module definitions. */
export function validateCompanyDependentOptions(model: string, name: string, f: FieldDef): void {
  const label = `${model}.${name}`;
  if (f.companyDependent !== undefined && typeof f.companyDependent !== 'boolean') {
    throw new ValidationError(`Invalid companyDependent flag on '${label}'`);
  }
  if (!f.companyDependent) return;
  if (!COMPANY_VALUE_TYPES.has(f.type) || Object.hasOwn(MAGIC_FIELDS, name) || COMPANY_VALUE_SYSTEM_FIELDS.has(name)) {
    throw new ValidationError(`'${label}' is not eligible for company-dependent storage`);
  }
  if (f.required || f.unique || f.translate || f.compute || f.computeExpr !== undefined || f.related
    || f.store === false || f.depends?.length || f.defaultExpr !== undefined || f.currencyField
    || typeof f.digits === 'string' || f.tracking || f.ratchet || f.aggregator) {
    throw new ValidationError(`Unsupported options on company-dependent field '${label}'`);
  }
  if (f.ondelete !== undefined && (f.type !== 'many2one' || !['set null', 'restrict'].includes(f.ondelete))) {
    throw new ValidationError(`Company-dependent field '${label}' supports only many2one ondelete 'set null' or 'restrict'`);
  }
  const value = f.default;
  if (value == null) return;
  const text = typeof value === 'string';
  let valid = false;
  switch (f.type) {
    case 'char': case 'text': case 'html': valid = text; break;
    case 'integer': valid = typeof value === 'number' && Number.isInteger(value) && value >= -2_147_483_648 && value <= 2_147_483_647; break;
    case 'float': case 'monetary': valid = typeof value === 'number' && Number.isFinite(value); break;
    case 'boolean': valid = typeof value === 'boolean'; break;
    case 'date': valid = text && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
      && new Date(value).toISOString().slice(0, 10) === value; break;
    case 'datetime': valid = text && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      && !Number.isNaN(Date.parse(value)); break;
    case 'selection': valid = text && (f.selection ?? []).some(([key]) => key === value); break;
    // Raw target IDs are tenant-local and cannot be verified as literal fallbacks across companies.
    case 'many2one': break;
  }
  if (!valid) throw new ValidationError(`Company-dependent field '${label}' requires a supported literal default`);
}

/** Field types a lockAfterCreate flag may apply to (see recordset.ts checkLockedFields). */
const LOCKABLE_TYPES = new Set<string>(['char', 'text', 'integer', 'float', 'monetary', 'boolean', 'date', 'datetime', 'selection', 'many2one']);

/**
 * lockAfterCreate compares one stored value, so it covers only stored, plain scalar and many2one fields. Shared by
 * module-defined fields (model registry) and custom fields (metadata store), so neither can skip the rule (#75 N-L1).
 */
export function validateLockAfterCreate(model: string, name: string, f: FieldDef): void {
  if (f.lockAfterCreate === undefined) return;
  if (typeof f.lockAfterCreate !== 'boolean') throw new ValidationError(`Invalid lockAfterCreate on '${model}.${name}'`);
  if (f.lockAfterCreate && (!LOCKABLE_TYPES.has(f.type) || f.companyDependent || f.compute || f.computeExpr || f.related || f.store === false)) {
    throw new ValidationError(`lockAfterCreate on '${model}.${name}' needs a stored char, text, number, boolean, date, selection or many2one field`);
  }
}

function mergeFields(base: Record<string, FieldDef>, additions: Record<string, FieldDef>): Record<string, FieldDef> {
  const result = { ...base };
  for (const [name, next] of Object.entries(additions)) {
    const previous = result[name];
    // A type change is a replacement: carrying compute, relation or access attributes from
    // an incompatible field can silently change the meaning and security of the new one.
    const inherited = previous && (!next.type || previous.type === next.type) ? previous : undefined;
    const field = { ...inherited, ...next };
    if (next.selectionAdd) {
      if (field.type !== 'selection' || !inherited?.selection) {
        throw new EngineError(`selectionAdd on '${name}' requires an inherited selection`);
      }
      const options = new Map(next.selection ?? inherited.selection);
      for (const [key, label] of next.selectionAdd) options.set(key, label);
      field.selection = [...options];
      delete field.selectionAdd;
    }
    result[name] = field;
  }
  return result;
}

export function tableName(model: string): string {
  return model.replace(/\./g, '_');
}

/**
 * Merge model definitions in load order (module dependency order).
 * - def with `name` already defined and listed in `extends` => extension (Odoo _inherit same name)
 * - def with a new `name` and `extends` => copies fields of the parents (mixin / prototype)
 */
export function resolveModels(defs: readonly ModelDef[]): Map<string, ResolvedModel> {
  const merged = new Map<string, ModelDef>();

  for (const def of defs) {
    if (!NAME_RE.test(def.name)) throw new EngineError(`Invalid model name '${def.name}'`);
    for (const f of Object.keys(def.fields)) {
      if (def.fields[f].delegated) throw new EngineError(`Field '${def.name}.${f}' cannot declare a delegation route`);
      if (!FIELD_RE.test(f)) throw new EngineError(`Invalid field name '${def.name}.${f}'`);
    }
    const existing = merged.get(def.name);
    if (existing) {
      if (!def.extends?.includes(def.name)) {
        throw new EngineError(`Model '${def.name}' defined twice; use extends: ['${def.name}'] to extend it`);
      }
      // Mixins listed next to the model itself (extends: ['res.partner', 'mail.thread']) are copied
      // like prototype inheritance; members the model already has win over the mixin's.
      let current = existing;
      for (const parent of def.extends) {
        if (parent === def.name || current.extends?.includes(parent)) continue;
        const p = merged.get(parent);
        if (!p) throw new EngineError(`Model '${def.name}' extends unknown model '${parent}'`);
        const names = new Set((current.constraints ?? []).map((c) => c.name));
        current = {
          ...current,
          extends: [...(current.extends ?? []), parent],
          fields: { ...Object.fromEntries(Object.entries(p.fields).filter(([n]) => !Object.hasOwn(current.fields, n))), ...current.fields },
          constraints: [...(current.constraints ?? []), ...(p.constraints ?? []).filter((c) => !names.has(c.name))],
          onchange: { ...p.onchange, ...current.onchange },
          methods: { ...p.methods, ...current.methods },
        };
      }
      merged.set(def.name, {
        ...current,
        ...def,
        extends: current.extends,
        origin: existing.origin, // a custom extension must not turn a module model into a custom one
        fields: mergeFields(current.fields, def.fields),
        constraints: [...(current.constraints ?? []), ...(def.constraints ?? [])],
        onchange: { ...current.onchange, ...def.onchange },
        methods: { ...current.methods, ...def.methods },
      });
      continue;
    }
    let base: ModelDef = { ...def, fields: {}, constraints: [], onchange: {}, methods: {} };
    for (const parent of def.extends ?? []) {
      const p = merged.get(parent);
      if (!p) throw new EngineError(`Model '${def.name}' extends unknown model '${parent}'`);
      base = {
        ...base,
        fields: mergeFields(base.fields, p.fields),
        constraints: [...(base.constraints ?? []), ...(p.constraints ?? [])],
        onchange: { ...p.onchange, ...base.onchange },
        methods: { ...p.methods, ...base.methods },
      };
    }
    merged.set(def.name, {
      ...base,
      fields: mergeFields(base.fields, def.fields),
      constraints: [...(base.constraints ?? []), ...(def.constraints ?? [])],
      onchange: { ...base.onchange, ...def.onchange },
      methods: { ...base.methods, ...def.methods },
    });
  }

  const out = new Map<string, ResolvedModel>();
  for (const [name, def] of merged) {
    const fields = new Map<string, ResolvedField>();
    const companyDependentFields = new Map<string, ResolvedField>();
    const all = def.abstract ? def.fields : { ...MAGIC_FIELDS, ...def.fields };
    for (const [fname, f] of Object.entries(all)) {
      validateCompanyDependentOptions(name, fname, f);
      validateLockAfterCreate(name, fname, f);
      if (f.computeExpr !== undefined && typeof f.computeExpr !== 'string') throw new EngineError(`Invalid compute expression on '${name}.${fname}'`);
      if (f.defaultExpr !== undefined && typeof f.defaultExpr !== 'string') throw new EngineError(`Invalid default expression on '${name}.${fname}'`);
      if (f.defaultExpr !== undefined && f.default !== undefined) throw new EngineError(`Field '${name}.${fname}' cannot have both default and defaultExpr`);
      if (f.defaultExpr !== undefined) try {
        const ast = parseExpression(f.defaultExpr);
        if (containsBareRecord(ast) || extractDependencies(f.defaultExpr).length) throw new Error('default expressions cannot depend on record fields');
      } catch (err) {
        throw new EngineError(`Invalid default expression on '${name}.${fname}': ${err instanceof Error ? err.message : String(err)}`);
      }
      if (f.translate !== undefined && (typeof f.translate !== 'boolean' || (f.translate && (!['char', 'text', 'html'].includes(f.type) || !!f.compute || !!f.computeExpr || !!f.related)))) throw new EngineError(`Invalid translate flag on '${name}.${fname}'`);
      if (f.translate && f.unique) throw new EngineError(`Translated field '${name}.${fname}' cannot be unique`);
      if (f.copy !== undefined && typeof f.copy !== 'boolean') throw new EngineError(`Invalid copy flag on '${name}.${fname}'`);
      if (f.aggregator !== undefined && !['sum', 'avg', 'min', 'max', 'count', 'count_distinct'].includes(f.aggregator)) throw new EngineError(`Invalid aggregator on '${name}.${fname}'`);
      if (typeof f.digits === 'string') {
        if (f.type !== 'float' || !PRECISION_NAME_RE.test(f.digits)) throw new EngineError(`Invalid digits on '${name}.${fname}'`);
      } else if (f.digits && (!Array.isArray(f.digits) || f.digits.length !== 2 || f.type !== 'float' || !Number.isInteger(f.digits[0]) || !Number.isInteger(f.digits[1]) || f.digits[0] < 1 || f.digits[0] > 1000 || f.digits[1] < 0 || f.digits[1] > f.digits[0])) {
        throw new EngineError(`Invalid digits on '${name}.${fname}'`);
      }
      if ((f.type === 'many2one' || f.type === 'one2many' || f.type === 'many2many') && !f.comodel) {
        throw new EngineError(`Field '${name}.${fname}' needs a comodel`);
      }
      const resolved = { ...f, name: fname, model: name };
      if (f.companyDependent) {
        if (def.abstract || def.transient || def.recName === fname || (def.origin === 'custom' && fname === 'x_name')
          || def.nameSearchFields?.includes(fname) || def.order?.split(',').some((part) => part.trim().split(/\s+/)[0] === fname)) {
          throw new ValidationError(`'${name}.${fname}' cannot use company-dependent storage on this model or naming/order field`);
        }
        companyDependentFields.set(fname, resolved);
      } else {
        fields.set(fname, resolved);
      }
    }
    if (def.table !== undefined && !FIELD_RE.test(def.table)) throw new EngineError(`Invalid table name '${def.table}'`);
    const table = def.abstract ? null : (def.table ?? tableName(name));
    if (table?.startsWith(COMPANY_VALUES_PREFIX)) throw new EngineError(`Table '${table}' uses a reserved company-value prefix`);
    out.set(name, { name, table, fields, def, ...(companyDependentFields.size ? { companyDependentFields } : {}) });
  }
  // Import delegated fields only after every model is known. Local fields take precedence.
  const delegationDone = new Set<string>();
  const delegationActive = new Set<string>();
  const addDelegated = (model: ResolvedModel): void => {
    if (delegationDone.has(model.name)) return;
    if (delegationActive.has(model.name)) throw new EngineError(`Delegation cycle on '${model.name}'`);
    delegationActive.add(model.name);
    for (const [parentName, via] of Object.entries(model.def.delegates ?? {})) {
      const parent = out.get(parentName);
      const link = model.fields.get(via);
      if (!parent?.table || !link || link.type !== 'many2one' || link.comodel !== parentName || !link.required || link.compute || link.related || link.delegated) {
        throw new EngineError(`Delegation from '${model.name}' to '${parentName}' requires a required many2one link`);
      }
      if (link.ondelete && link.ondelete !== 'restrict') throw new EngineError(`Delegation link '${model.name}.${via}' must restrict parent deletion`);
      link.ondelete = 'restrict';
      addDelegated(parent);
      const fields = model.fields as Map<string, ResolvedField>;
      for (const [name, source] of parent.fields) {
        if (MAGIC_FIELDS[name] || fields.has(name)) continue;
        const attrs = { ...source };
        delete attrs.compute;
        delete attrs.computeExpr;
        delete attrs.inverseExpr;
        delete attrs.searchExpr;
        delete attrs.related;
        delete attrs.store;
        delete attrs.default;
        fields.set(name, { ...attrs, name, model: model.name, delegated: { model: parentName, via, field: name } });
      }
    }
    delegationActive.delete(model.name);
    delegationDone.add(model.name);
  };
  for (const model of out.values()) addDelegated(model);

  for (const m of out.values()) {
    if (m.companyDependentFields) {
      if (!out.get('res.company')?.table) throw new ValidationError('Company-dependent fields require res.company');
      for (const f of m.companyDependentFields.values()) {
        if (f.type === 'many2one' && !out.get(f.comodel!)?.table) {
          throw new ValidationError(`Company-dependent relation '${m.name}.${f.name}' requires a concrete target`);
        }
        if (f.checkCompany && f.type !== 'many2one') {
          throw new ValidationError(`checkCompany on '${m.name}.${f.name}' requires a many2one field`);
        }
      }
    }
    for (const f of m.fields.values()) {
      if (f.comodel && !out.has(f.comodel)) {
        throw new EngineError(`Field '${m.name}.${f.name}' references unknown model '${f.comodel}'`);
      }
    }
  }
  const byTable = new Map<string, string>();
  for (const m of out.values()) {
    if (!m.table) continue;
    const other = byTable.get(m.table);
    if (other) throw new EngineError(`Models '${other}' and '${m.name}' both map to table '${m.table}'`);
    byTable.set(m.table, m.name);
  }
  for (const m of out.values()) {
    for (const f of m.fields.values() as Iterable<ResolvedField>) {
      if (f.delegated) continue;
      resolveRelational(out, m, f);
      if (f.checkCompany && f.type !== 'many2one') throw new EngineError(`checkCompany on '${m.name}.${f.name}' requires a many2one field`);
      if (f.currencyField) {
        const currency = m.fields.get(f.currencyField);
        const rounding = currency?.comodel ? out.get(currency.comodel)?.fields.get('rounding') : undefined;
        if (f.type !== 'monetary' || !!currency?.delegated || currency?.type !== 'many2one' || !rounding || !['float', 'monetary'].includes(rounding.type)) {
          throw new EngineError(`Monetary field '${m.name}.${f.name}' needs a currency many2one with a numeric rounding field`);
        }
        if ((f.compute || f.computeExpr || f.related) && f.store) {
          f.depends = [...new Set([...(f.depends ?? []), `${f.currencyField}.rounding`])];
        }
      }
    }
    if (m.fields.has('parent_path')) {
      const path = m.fields.get('parent_path')!;
      const parent = m.fields.get('parent_id');
      if (!['char', 'text'].includes(path.type) || !parent || parent.type !== 'many2one' || parent.comodel !== m.name) {
        throw new EngineError(`Model '${m.name}' parent_path requires a char/text field and a self many2one parent_id`);
      }
    }
    for (const [key, handler] of Object.entries(m.def.onchange ?? {})) {
      if (!m.fields.has(key)) throw new EngineError(`Onchange handler references unknown field '${m.name}.${key}'`);
      if (typeof handler === 'string') try {
        parseExpression(handler);
        for (const dep of extractDependencies(handler)) walkPath(out, m, dep, `${m.name}.${key} onchange`);
      } catch (err) {
        throw new EngineError(`Invalid onchange expression on '${m.name}.${key}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const constraint of m.def.constraints ?? []) {
      if (constraint.fields?.some(field => m.companyDependentFields?.has(field))) {
        throw new ValidationError(`Constraint '${m.name}.${constraint.name}' cannot depend on company-dependent fields`);
      }
      if (!constraint.expression) continue;
      try {
        const ast = parseExpression(constraint.expression);
        if (containsBareRecord(ast)) throw new Error('constraint expressions must select explicit local fields');
        for (const dep of extractDependencies(constraint.expression)) {
          if (dep.includes('.')) throw new Error(`constraint dependency '${dep}' must be a local field`);
          const field = m.fields.get(dep);
          if (!field || field.delegated || field.related || ['write_uid', 'write_date', 'parent_path'].includes(dep) ||
              ['many2one', 'one2many', 'many2many'].includes(field.type) ||
              field.compute && !field.computeExpr || field.computeExpr && !field.store) {
            throw new Error(`constraint dependency '${dep}' must be a local stored scalar column`);
          }
          // Stored expression fields are permitted only after the stored-compute validator
          // below has proved their inputs are unrestricted, stored (so triggers keep them fresh) and deterministic.
        }
      } catch (err) {
        throw new EngineError(`Invalid constraint expression '${constraint.name}' on '${m.name}': ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  // A relation table may be shared only by the two sides of one relation (same tables and columns).
  const relations = new Map<string, { key: string; owner: string }>();
  for (const m of out.values()) {
    for (const f of m.fields.values() as Iterable<ResolvedField>) {
      if (f.delegated || f.type !== 'many2many' || !f.relationTable || f.compute || f.computeExpr || f.related) continue;
      if (byTable.has(f.relationTable) || f.relationTable.startsWith('nx_')) {
        throw new EngineError(`many2many '${m.name}.${f.name}' relation table '${f.relationTable}' clashes with a model or engine table`);
      }
      const coTable = out.get(f.comodel!)!.table!;
      const a = `${m.table}.${f.column1}`;
      const b = `${coTable}.${f.column2}`;
      const key = a < b ? `${a}|${b}` : `${b}|${a}`;
      const seen = relations.get(f.relationTable);
      if (seen && seen.key !== key) {
        throw new EngineError(`many2many '${m.name}.${f.name}' reuses relation table '${f.relationTable}' of ${seen.owner} with different tables/columns`);
      }
      relations.set(f.relationTable, { key, owner: `${m.name}.${f.name}` });
    }
  }
  propagateRelatedGroups(out);
  for (const m of out.values()) {
    for (const f of m.fields.values() as Iterable<ResolvedField>) {
      if (f.delegated) continue;
      validateComputedRuleOptions(m.name, f.name, f);
      if (f.related) {
        if (f.compute || f.computeExpr) throw new EngineError(`Field '${m.name}.${f.name}' cannot be both related and computed`);
        const end = walkPath(out, m, f.related, `${m.name}.${f.name} related`);
        if (end.type !== f.type) {
          throw new EngineError(`Related field '${m.name}.${f.name}' is ${f.type} but '${f.related}' is ${end.type}`);
        }
        f.depends = [...new Set([f.related, ...(f.currencyField && f.store ? [`${f.currencyField}.rounding`] : [])])];
        if (!f.comodel && end.comodel) f.comodel = end.comodel;
      }
      if (f.computeExpr) {
        if (f.compute) throw new EngineError(`Field '${m.name}.${f.name}' cannot have both compute and computeExpr`);
        try {
          const deps = extractDependencies(f.computeExpr);
          const ast = parseExpression(f.computeExpr);
          if (containsBareRecord(ast)) throw new Error('expression must select explicit record fields');
          if (f.store && containsExternalExpressionReference(ast, out, m)) {
            throw new Error('stored expression cannot use identity, context, time, or helper values');
          }
          f.depends = [...new Set([...(f.depends ?? []), ...deps])];
          for (const dep of f.depends) walkPath(out, m, dep, `${m.name}.${f.name} depends`);
          if (f.store) for (const dep of f.depends) checkStoredExpressionDependency(out, m, dep);
        } catch (err) {
          throw new EngineError(`Invalid expression or dependency on '${m.name}.${f.name}': ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (f.inverseExpr || f.searchExpr) {
        const localScalar = (name: string) => {
          const source = m.fields.get(name);
          return source && isColumn(source) && !source.delegated && !source.related && !source.compute
            && !source.computeExpr && !source.translate && isComputedRuleScalar(source);
        };
        if (f.depends?.some((name) => !localScalar(name))) {
          throw new ValidationError(`Computed rules on '${m.name}.${f.name}' require local scalar dependencies`);
        }
        for (const name of Object.keys(f.inverseExpr ?? {})) {
          if (!f.depends?.includes(name) || !localScalar(name) || m.fields.get(name)?.readonly
            || Object.hasOwn(MAGIC_FIELDS, name) || COMPANY_VALUE_SYSTEM_FIELDS.has(name)) {
            throw new ValidationError(`Invalid inverse target '${name}' on '${m.name}.${f.name}'`);
          }
        }
      }
      if (f.currencyField && f.store && (f.compute || f.computeExpr || f.related)) checkStoredExpressionDependency(out, m, `${f.currencyField}.rounding`);
      if (f.compute || f.computeExpr || f.related) {
        if (MAGIC_FIELDS[f.name]) throw new EngineError(`Field '${m.name}.${f.name}' cannot be computed`);
        if (typeof f.compute === 'string' && !(m.def.methods && Object.hasOwn(m.def.methods, f.compute))) {
          throw new EngineError(`Compute method '${f.compute}' not found on '${m.name}'`);
        }
        if (f.store && (f.type === 'one2many' || f.type === 'many2many')) {
          throw new EngineError(`Stored computed x2many '${m.name}.${f.name}' is not supported`);
        }
        for (const dep of f.depends ?? []) walkPath(out, m, dep, `${m.name}.${f.name} depends`);
      }
    }
  }
  const expressionGraph = new Map<string, string[]>();
  for (const m of out.values()) for (const f of m.fields.values() as Iterable<ResolvedField>) {
    if (!f.computeExpr) continue;
    const source = `${m.name}.${f.name}`;
    // every field along a dependency path is an input (a hop through another expression field too)
    const edges = (f.depends ?? []).flatMap((dep) => pathFields(out, m, dep)
      .filter((target) => target.computeExpr)
      .map((target) => `${target.model}.${target.name}`));
    expressionGraph.set(source, edges);
  }
  const visitedExpressions = new Set<string>();
  const activeExpressions = new Set<string>();
  const visitExpression = (name: string): void => {
    if (activeExpressions.has(name)) throw new EngineError(`Computed expression dependency cycle at '${name}'`);
    if (visitedExpressions.has(name)) return;
    activeExpressions.add(name);
    for (const next of expressionGraph.get(name) ?? []) visitExpression(next);
    activeExpressions.delete(name);
    visitedExpressions.add(name);
  };
  for (const name of expressionGraph.keys()) visitExpression(name);
  return out;
}

/**
 * A related field must not expose a field restricted to some groups, nor reach it through a
 * restricted hop. Runs to a fixed point before any dependency validation, so the result does not
 * depend on model or field order (a related field over another related field included). The end
 * field's groups win; otherwise the nearest restricted hop's groups are used.
 */
function propagateRelatedGroups(models: ReadonlyMap<string, ResolvedModel>): void {
  for (let changed = true; changed;) {
    changed = false;
    for (const m of models.values()) for (const f of m.fields.values() as Iterable<ResolvedField>) {
      if (f.delegated || !f.related || f.groups?.length) continue;
      let path: ResolvedField[];
      try {
        walkPath(models, m, f.related, `${m.name}.${f.name} related`);
        path = pathFields(models, m, f.related);
      } catch {
        continue; // reported by the validation pass
      }
      const source = [...path].reverse().find((hop) => hop.groups?.length);
      if (source) {
        f.groups = [...source.groups!];
        changed = true;
      }
    }
  }
}

/** Maximum relational hops in a stored expression dependency path (`a.b.c` = 2 hops). */
export const MAX_STORED_EXPRESSION_HOPS = 4;

/** Every field along a (validated) dependency path, in order. */
function pathFields(models: ReadonlyMap<string, ResolvedModel>, model: ResolvedModel, path: string): ResolvedField[] {
  const fields: ResolvedField[] = [];
  let cur = model;
  for (const part of path.split('.')) {
    const f = cur.fields.get(part) as ResolvedField;
    fields.push(f);
    if (f.comodel) cur = models.get(f.comodel)!;
  }
  return fields;
}

/**
 * Stored expressions are recomputed as superuser by the dependency triggers in orm/compute.ts
 * (Odoo `@api.depends('line_ids.price_subtotal')`), so the stored value never depends on who
 * triggered it. Every field along a dependency path must therefore be unrestricted (no groups),
 * untranslated, not an engine bookkeeping column, and either a column or itself stored (a
 * non-stored compute never fires a trigger). Paths may traverse many2one / one2many / many2many
 * fields, at most MAX_STORED_EXPRESSION_HOPS hops deep.
 */
function checkStoredExpressionDependency(models: ReadonlyMap<string, ResolvedModel>, model: ResolvedModel, dep: string): void {
  const hops = dep.split('.').length - 1;
  if (hops > MAX_STORED_EXPRESSION_HOPS) {
    throw new Error(`stored expression dependency '${dep}' is deeper than ${MAX_STORED_EXPRESSION_HOPS} relational hops`);
  }
  for (const source of pathFields(models, model, dep)) {
    if (source.delegated || source.groups?.length || source.translate ||
        ['write_uid', 'write_date', 'parent_path'].includes(source.name) ||
        (source.compute || source.computeExpr || source.related) && !source.store) {
      throw new Error(`stored expression dependency '${dep}' must be an unrestricted local scalar column or a path of unrestricted stored fields ('${source.model}.${source.name}' is not)`);
    }
  }
}

/** Prove precision arguments cannot resolve a tenant decimal.precision name. */
function numericExpression(node: ExprNode, models: ReadonlyMap<string, ResolvedModel>, model: ResolvedModel): boolean {
  switch (node.kind) {
    case 'literal': return node.value === null || typeof node.value === 'number';
    case 'path': {
      const parts = node.parts[0] === 'record' ? node.parts.slice(1) : node.parts;
      try { return ['integer', 'float', 'monetary'].includes(walkPath(models, model, parts.join('.'), 'float precision').type); }
      catch { return false; }
    }
    case 'unary': return node.op !== 'not' && numericExpression(node.value, models, model);
    case 'binary': return ['+', '-', '*', '/', '%', '**', 'or', 'and', '??'].includes(node.op) && numericExpression(node.left, models, model) && numericExpression(node.right, models, model);
    case 'conditional': return numericExpression(node.yes, models, model) && numericExpression(node.no, models, model);
    case 'call': return node.callee.kind === 'path' && node.callee.parts.length === 1 && ['round', 'abs', 'currency', 'float', 'uom', 'float_round', 'float_compare'].includes(node.callee.parts[0]!);
    case 'method': return ['sum', 'count'].includes(node.name);
    case 'array': return false;
  }
}

function containsExternalExpressionReference(node: ExprNode, models: ReadonlyMap<string, ResolvedModel>, model: ResolvedModel): boolean {
  const external = (child: ExprNode) => containsExternalExpressionReference(child, models, model);
  switch (node.kind) {
    case 'path': return node.parts.length > 0 && (isImpureHelper(node.parts[0]!) || node.parts[0] === 'record' && node.parts.length < 2);
    case 'array': return node.values.some(external);
    case 'unary': return external(node.value);
    case 'binary': return external(node.left) || external(node.right);
    case 'conditional': return external(node.test) || external(node.yes) || external(node.no);
    case 'call': {
      if (node.callee.kind === 'path' && node.callee.parts.length === 1 && ['float_round', 'float_compare', 'float_is_zero'].includes(node.callee.parts[0]!)) {
        const precisionIndex = node.callee.parts[0] === 'float_compare' ? 2 : 1;
        // A value increment is explicit in the final slot; otherwise the digits/increment must
        // be numeric. Names remain impure because changing tenant configuration fires no trigger.
        return node.args.slice(precisionIndex).some((precision) => !numericExpression(precision, models, model)) || node.args.some(external);
      }
      return external(node.callee) || node.args.some(external);
    }
    case 'method': return external(node.receiver) || node.args.some(external);
    case 'literal': return false;
  }
}

function containsBareRecord(node: ExprNode): boolean {
  switch (node.kind) {
    case 'path': return node.parts[0] === 'record' && node.parts.length === 1;
    case 'array': return node.values.some(containsBareRecord);
    case 'unary': return containsBareRecord(node.value);
    case 'binary': return containsBareRecord(node.left) || containsBareRecord(node.right);
    case 'conditional': return containsBareRecord(node.test) || containsBareRecord(node.yes) || containsBareRecord(node.no);
    case 'call': return containsBareRecord(node.callee) || node.args.some(containsBareRecord);
    case 'method': return containsBareRecord(node.receiver) || node.args.some(containsBareRecord);
    case 'literal': return false;
  }
}

/** Follow a dotted path through relational fields and return the last field. */
export function walkPath(
  models: ReadonlyMap<string, ResolvedModel>, model: ResolvedModel, path: string, what: string,
): ResolvedField {
  const parts = path.split('.');
  let cur = model;
  let f: ResolvedField | undefined;
  for (let i = 0; i < parts.length; i++) {
    if (cur.companyDependentFields?.has(parts[i])) {
      throw new EngineError(`${what}: dependency on company-dependent field '${cur.name}.${parts[i]}' is not supported`);
    }
    f = cur.fields.get(parts[i]) as ResolvedField | undefined;
    if (!f) throw new EngineError(`${what}: unknown field '${cur.name}.${parts[i]}' in '${path}'`);
    if (f.delegated) throw new EngineError(`${what}: dependencies through delegated fields are not supported`);
    if (i < parts.length - 1) {
      if (!f.comodel) throw new EngineError(`${what}: '${cur.name}.${parts[i]}' is not relational in '${path}'`);
      cur = models.get(f.comodel)!;
    }
  }
  return f!;
}

/** Fill many2many relation defaults and check one2many inverses (mutates the resolved field copy). */
function resolveRelational(models: ReadonlyMap<string, ResolvedModel>, m: ResolvedModel, f: ResolvedField): void {
  if (f.compute || f.computeExpr || f.related) return;
  const co = f.comodel ? models.get(f.comodel)! : undefined;
  if (f.type === 'one2many') {
    const inv = f.inverseName ? co!.fields.get(f.inverseName) : undefined;
    if (!inv || inv.type !== 'many2one' || inv.comodel !== m.name) {
      throw new EngineError(`one2many '${m.name}.${f.name}' needs inverseName = a many2one on '${co!.name}' to '${m.name}'`);
    }
  }
  if (f.type === 'many2many') {
    if (!m.table || !co!.table) throw new EngineError(`many2many '${m.name}.${f.name}' needs concrete models`);
    if (m.table === co!.table && !(f.relationTable && f.column1 && f.column2)) {
      throw new EngineError(`Self many2many '${m.name}.${f.name}' needs relationTable, column1 and column2`);
    }
    f.relationTable ??= `${[m.table, co!.table].sort().join('_')}_rel`;
    f.column1 ??= `${m.table}_id`;
    f.column2 ??= `${co!.table}_id`;
    for (const id of [f.relationTable, f.column1, f.column2]) {
      if (!FIELD_RE.test(id) || id.length > 63) throw new EngineError(`Invalid many2many identifier '${id}' on '${m.name}.${f.name}'`);
    }
    if (f.column1 === f.column2) throw new EngineError(`many2many '${m.name}.${f.name}' columns must differ`);
  }
}

/** Normalize and validate the language used in SQL and translation maps. */
export function translationLanguage(lang: unknown): string {
  if (lang === undefined) return 'en_US';
  if (typeof lang !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(lang)) throw new EngineError('Invalid language');
  return lang;
}

/** A field is a real column when stored and not x2many. */
export function isColumn(f: FieldDef): boolean {
  if (f.delegated || f.companyDependent) return false;
  if (f.type === 'one2many' || f.type === 'many2many') return false;
  if ((f.compute || f.computeExpr || f.related) && !f.store) return false;
  return true;
}

/** Installed modules of a model map built by a ModelRegistry with a module source. */
const builtModules = new WeakMap<ReadonlyMap<string, ResolvedModel>, ReadonlySet<string>>();

/** The installed-module set recorded for a map produced by `ModelRegistry.build()`, if any. */
export function installedModulesOf(models: ReadonlyMap<string, ResolvedModel>): ReadonlySet<string> | undefined {
  return builtModules.get(models);
}

export class ModelRegistry implements Registry {
  private current = new Map<string, ResolvedModel>();
  private moduleSource?: () => Promise<Iterable<string>>;

  constructor(private readonly source: () => Promise<readonly ModelDef[]>) {}

  get models(): ReadonlyMap<string, ResolvedModel> {
    return this.current;
  }

  /** Installed catalog modules of the current map (see Registry.modules). */
  get modules(): ReadonlySet<string> | undefined {
    return builtModules.get(this.current);
  }

  /** Read the installed module names on every build (same transaction as the model source). */
  setModuleSource(source: () => Promise<Iterable<string>>): void {
    this.moduleSource = source;
  }

  get(name: string): ResolvedModel {
    const m = this.current.get(name);
    if (!m) throw new EngineError(`Unknown model '${name}'`);
    return m;
  }

  /** Build the new map fully before swapping, so readers never see a half-built registry. */
  async reload(): Promise<void> {
    this.swap(await this.build());
  }

  /** Resolve the source into a new model map without installing it (throws on invalid defs). */
  async build(): Promise<Map<string, ResolvedModel>> {
    const map = resolveModels(await this.source());
    if (this.moduleSource) builtModules.set(map, new Set(await this.moduleSource()));
    return map;
  }

  /** Install a map previously produced by `build()` (atomic reference swap). */
  swap(models: Map<string, ResolvedModel>): void {
    this.current = models;
  }
}
