import { AccessError, EngineError, type AccessOperation, type Domain, type DomainTerm } from '../contracts/index.js';
import type { EnvImpl } from '../orm/env.js';
import { compileDomain } from '../domain/compile.js';
import { evaluateRuleExpression } from './rule-expression.js';
import { isElevationBlocked } from './records.js';

/**
 * Access control (ADR 0001 §8), evaluated in the engine for every non-superuser env:
 *  1. ACL (nx_access): the operation is allowed on the model if any row whose group is empty or
 *     one of the user's groups grants it. No matching row = denied.
 *  2. Record rules (nx_rule): global rules (no groups) are ANDed; rules of the user's groups are
 *     ORed together; the result is ANDed with the globals. Rules of other groups are ignored.
 *     Field-scoped rules (ir.rule.field_names) apply to write / create only when a named field is written and
 *     form their own block (scoped globals ANDed, scoped group rules ORed) ANDed on top: they only restrict.
 *  3. Field groups (FieldDef.groups): fields restricted to groups the user lacks.
 *
 * Rule domains are JSON domains whose values may be placeholders `{ "$ctx": name }` with name one
 * of: uid, company_id, company_ids, group_codes.
 */
export interface UserSecurity {
  uid: number;
  groups: ReadonlySet<string>;
  companyId: number | null;
  valueCompanyId: number | null; // first validated selection, or the user's primary company
  companyIds: number[];       // active companies of this env
  allowedCompanyIds: number[];
  acl: Map<string, Promise<Record<AccessOperation, boolean>>>;
  /** all record rules of the tenant, loaded once per env family */
  /** `fields`: null for a record-wide rule, else the rule applies to write / create only when one of them is written */
  ruleRows: { model: string; groups: string[]; domain: Domain | string; perms: Record<AccessOperation, boolean>; fields: string[] | null }[];
  rules: Map<string, Domain | null>;
}

export function userSecurity(env: EnvImpl): Promise<UserSecurity> {
  env.security.promise ??= load(env);
  const p = env.security.promise as Promise<UserSecurity>;
  // do not keep a failed load around (e.g. retry after the user was fixed)
  p.catch(() => { if (env.security.promise === p) env.security.promise = undefined; });
  return p;
}

async function load(env: EnvImpl): Promise<UserSecurity> {
  if (!env.registry.models.has('res.users')) {
    throw new AccessError('Security models are not installed; only superuser environments can run');
  }
  const su = env.sudo();
  const rows = await su.withContext({ activeTest: false }).model('res.users').search([['id', '=', env.uid]]);
  if (!rows.ids.length) throw new AccessError(`User ${env.uid} does not exist`);
  const [u] = await rows.read(['active', 'company_id', 'company_ids', 'group_ids']);
  if (!u.active) throw new AccessError(`User ${env.uid} is archived`);

  // group closure over implied_ids
  const groupIds = new Set<number>(u.group_ids as number[]);
  let frontier = [...groupIds];
  while (frontier.length) {
    const implied = (await su.model('res.groups').browse(frontier).read(['implied_ids'])).flatMap((g) => g.implied_ids as number[]);
    frontier = implied.filter((g) => !groupIds.has(g));
    frontier.forEach((g) => groupIds.add(g));
  }
  const codes = groupIds.size
    ? (await su.model('res.groups').browse([...groupIds]).read(['code'])).map((g) => g.code as string)
    : [];

  const companyId = (u.company_id as number | null) ?? null;
  const allowed = [...new Set([...(companyId ? [companyId] : []), ...(u.company_ids as number[])])];
  const requested = env.companyIds.length ? env.companyIds : companyId ? [companyId] : [];
  const bad = requested.filter((c) => !allowed.includes(c));
  if (bad.length) throw new AccessError(`User ${env.uid} may not access companies ${bad.join(', ')}`);

  return {
    uid: env.uid, groups: new Set(codes), companyId, valueCompanyId: requested[0] ?? null, companyIds: requested, allowedCompanyIds: allowed,
    acl: new Map(), rules: new Map(), ruleRows: await loadRules(env),
  };
}

const PERM_COL: Record<AccessOperation, string> = {
  read: 'perm_read', write: 'perm_write', create: 'perm_create', unlink: 'perm_unlink',
};

/**
 * True when this env runs an elevated automation (run_as 'system') that allowlists `model`. Elevation relaxes
 * the ACL, the transition group gate, field writeGroups and lock_after_create for that model only. env.su stays
 * false, so record rules and company checks still apply. Protected, reference and shared-partner models are
 * never elevated, even when listed, so a row stored before the define-time check cannot elevate them.
 */
export function isElevatedModel(env: EnvImpl, model: string): boolean {
  return !env.su && !!env.elevatedModels?.has(model) && !isElevationBlocked(env, model);
}

/** Throw AccessError unless the ACL grants `op` on `model`. No-op for superuser envs. */
export async function checkModelAccess(env: EnvImpl, model: string, op: AccessOperation): Promise<void> {
  if (env.su) return;
  // elevated automation (run_as 'system'): only its allowlisted models skip the ACL. Record rules still apply.
  if (isElevatedModel(env, model)) return;
  const sec = await userSecurity(env);
  let p = sec.acl.get(model);
  if (!p) {
    p = (async () => {
      const rows = await env.db.query<{ group_code: string | null } & Record<string, boolean>>({
        text: `SELECT group_code, perm_read, perm_write, perm_create, perm_unlink FROM nx_access WHERE model = $1`, params: [model],
      });
      const out = { read: false, write: false, create: false, unlink: false } as Record<AccessOperation, boolean>;
      for (const r of rows) {
        if (r.group_code !== null && !sec.groups.has(r.group_code)) continue;
        for (const o of Object.keys(out) as AccessOperation[]) out[o] ||= !!r[PERM_COL[o]];
      }
      return out;
    })();
    sec.acl.set(model, p);
  }
  if (!(await p)[op]) {
    throw new AccessError(`You are not allowed to ${op} '${model}' records (user ${env.uid})`);
  }
}

async function loadRules(env: EnvImpl): Promise<UserSecurity['ruleRows']> {
  const rows = await env.db.query<{ model: string; groups: string[]; domain: Domain | string; fields: string[] | null } & Record<string, boolean>>({
    text: `SELECT model, groups, domain, perm_read, perm_write, perm_create, perm_unlink, fields FROM nx_rule ORDER BY id`, params: [],
  });
  return rows.map((r) => ({
    model: r.model, groups: r.groups, domain: r.domain,
    perms: { read: r.perm_read, write: r.perm_write, create: r.perm_create, unlink: r.perm_unlink },
    fields: r.fields?.length ? r.fields : null,
  }));
}

// Shared across all matching JSON and expression rules on one model/operation cache miss.
const RULE_DOMAIN_TIMEOUT_MS = 500;

/**
 * Combined record-rule domain for `op` on `model`, or null when no rule applies (sync, after load).
 *
 * `written` names the fields a write / create call writes. A field-scoped rule (`fields` set) is skipped only when
 * `written` is given for a write / create check and names none of its fields. Without `written` (lock, x2many
 * commands, other callers) and for read / unlink every rule applies, so an unknown write fails closed.
 * Result: (record-wide globals) AND (OR of record-wide group rules) AND (applicable scoped globals) AND
 * (OR of applicable scoped group rules). Scoped rules are an additional constraint and can never widen access.
 */
export function ruleDomainFor(sec: UserSecurity, model: string, op: AccessOperation, written?: readonly string[]): Domain | null {
  const scoped = written !== undefined && (op === 'write' || op === 'create');
  const hit = (r: UserSecurity['ruleRows'][number]): boolean => !scoped || !r.fields || r.fields.some((f) => written.includes(f));
  const matched = scoped
    ? sec.ruleRows.filter((r) => r.model === model && r.perms[op] && r.fields).flatMap((r) => r.fields!).filter((f) => written.includes(f))
    : null;
  const key = matched ? `${model}:${op}:${[...new Set(matched)].sort().join(',')}` : `${model}:${op}`;
  if (sec.rules.has(key)) return sec.rules.get(key)!;
  const deadline = performance.now() + RULE_DOMAIN_TIMEOUT_MS;
  const checkDeadline = (): void => {
    if (performance.now() >= deadline) throw new AccessError('Record rules failed closed: combined time quota exceeded');
  };
  // Record-wide rules combine as usual; field-scoped rules form a separate block ANDed on top, so a scoped rule can
  // only restrict further and never widens the record-wide group OR.
  const globals: Domain[] = [];
  const grouped: Domain[] = [];
  const scopedGlobals: Domain[] = [];
  const scopedGrouped: Domain[] = [];
  for (const r of sec.ruleRows) {
    if (r.model !== model || !r.perms[op] || !hit(r)) continue;
    if (r.groups.length && !r.groups.some((g) => sec.groups.has(g))) continue;
    let d: Domain;
    try {
      d = resolveRuleDomain(r.domain, sec, deadline);
    } finally {
      checkDeadline();
    }
    if (r.fields) (r.groups.length ? scopedGrouped : scopedGlobals).push(d);
    else (r.groups.length ? grouped : globals).push(d);
  }
  const parts = [...globals, ...scopedGlobals];
  if (grouped.length) parts.push(combine('|', grouped));
  if (scopedGrouped.length) parts.push(combine('|', scopedGrouped));
  const result = parts.length ? combine('&', parts) : null;
  checkDeadline();
  sec.rules.set(key, result);
  return result;
}

/** Combined record-rule domain for `op` on `model`, or null when no rule applies. */
export async function ruleDomain(env: EnvImpl, model: string, op: AccessOperation, written?: readonly string[]): Promise<Domain | null> {
  if (env.su) return null;
  return ruleDomainFor(await userSecurity(env), model, op, written);
}

/** Read-rule lookup for the domain compiler (applied to every traversed comodel), or undefined for superuser. */
export async function readRuleResolver(env: EnvImpl): Promise<((model: string) => Domain | null) | undefined> {
  if (env.su) return undefined;
  const sec = await userSecurity(env);
  return (model) => {
    const rule = ruleDomainFor(sec, model, 'read');
    return env.registry.get(model).def.transient ? combine('&', [rule ?? [], [['create_uid', '=', env.uid]]]) : rule;
  };
}

/** Throw AccessError unless every record in `ids` passes the record rules for `op`. */
export async function checkRecordRules(
  env: EnvImpl, model: string, ids: readonly number[], op: AccessOperation, written?: readonly string[],
): Promise<void> {
  if (env.su || ids.length === 0) return;
  if (env.registry.get(model).def.transient) {
    const own = await env.sudo().withContext({ activeTest: false }).model(model).searchCount([['id', 'in', [...ids]], ['create_uid', '=', env.uid]]);
    if (own !== new Set(ids).size) throw new AccessError(`Transient records of '${model}' belong to another user`);
  }
  const rule = await ruleDomain(env, model, op, written);
  if (!rule) return;
  // Rules are company-independent. Validate as a rule before the sudo search below.
  compileDomain(env.registry, env.registry.get(model), rule, [], 't', undefined, 'en_US');
  const ok = await env.sudo().withContext({ lang: 'en_US', activeTest: false }).model(model).searchCount(combine('&', [[['id', 'in', [...ids]]], rule]));
  assertRecordRuleCount(env, model, ids, op, ok);
}

export function assertRecordRuleCount(env: EnvImpl, model: string, ids: readonly number[], op: AccessOperation, allowed: number): void {
  if (allowed !== new Set(ids).size) {
    throw new AccessError(`Record rules forbid ${op} on some '${model}' records (user ${env.uid})`);
  }
}

/** Fields the user may not access because of FieldDef.groups. */
export async function hiddenFields(env: EnvImpl, model: string): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (env.su) return hidden;
  const meta = env.registry.get(model);
  const fields = [...meta.fields.values(), ...(meta.companyDependentFields?.values() ?? [])].filter((f) => f.groups?.length);
  if (!fields.length) return hidden;
  const sec = await userSecurity(env);
  for (const f of fields) if (!f.groups!.some((g) => sec.groups.has(g))) hidden.add(f.name);
  return hidden;
}

/** Combine domains with an n-ary operator in Polish notation. */
export function combine(op: '&' | '|', domains: readonly Domain[]): Domain {
  // an empty domain is TRUE: neutral for '&', absorbing for '|'
  if (op === '|' && domains.some((d) => !d.length)) return [];
  const nonEmpty = domains.filter((d) => d.length);
  if (!nonEmpty.length) return op === '&' ? [] : [['id', '=', 0]];
  const out: DomainTerm[] = [];
  for (let i = 1; i < nonEmpty.length; i++) out.push(op);
  for (const d of nonEmpty) out.push(...normalizeAnd(d));
  return out;
}

/** A domain with implicit top-level AND becomes one explicit expression. */
function normalizeAnd(d: Domain): DomainTerm[] {
  if (!Array.isArray(d)) throw new EngineError('Domain must be an array');
  let count = 0;
  let need = 1;
  for (const t of d) {
    if (need === 0) { count++; need = 1; }
    if (t === '&' || t === '|') need += 1;
    else if (t === '!') need += 0;
    else if (Array.isArray(t) && t.length === 3) need -= 1;
    else throw new EngineError(`Malformed domain term: ${JSON.stringify(t)}`);
  }
  // A dangling operator would otherwise swallow whatever is combined after this domain
  // (e.g. [X, '!'] + rule => X AND NOT rule): reject incomplete domains outright.
  if (need !== 0) throw new EngineError('Malformed domain: operator without operands');
  count++;
  return [...Array<DomainTerm>(count - 1).fill('&'), ...d];
}

/** Identity facts a rule domain may reference. */
export type RuleIdentity = Pick<UserSecurity, 'uid' | 'companyId' | 'companyIds' | 'groups'>;

/** Evaluates an NX-Expr rule domain or substitutes the placeholders of a JSON rule domain. */
export function resolveRuleDomain(domain: Domain | string, sec: RuleIdentity, deadline?: number): Domain {
  return typeof domain === 'string' ? evaluateRuleExpression(domain, sec, deadline) : substitute(domain, sec);
}

function substitute(domain: Domain, sec: RuleIdentity): Domain {
  const val = (v: unknown): unknown => {
    if (v && typeof v === 'object' && !Array.isArray(v) && '$ctx' in v) {
      switch ((v as { $ctx: string }).$ctx) {
        case 'uid': return sec.uid;
        case 'company_id': return sec.companyId ?? false;
        case 'company_ids': return sec.companyIds;
        case 'group_codes': return [...sec.groups];
        default: throw new AccessError(`Unknown rule placeholder ${JSON.stringify(v)}`);
      }
    }
    if (Array.isArray(v)) return v.map(val);
    return v;
  };
  return domain.map((t) => (Array.isArray(t) ? [t[0], t[1], val(t[2])] as unknown as DomainTerm : t));
}
