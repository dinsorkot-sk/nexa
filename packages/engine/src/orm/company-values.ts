import { AccessError, ValidationError, type Domain, type ResolvedModel } from '../contracts/index.js';
import { compileDomain, type CompanyColumnResolver } from '../domain/compile.js';
import { columnType, companyValueTableName, quoteIdent } from '../schema/sync.js';
import { checkModelAccess, hiddenFields, ruleDomain, userSecurity } from '../security/access.js';
import { SUPERUSER_ID, type EnvImpl } from './env.js';
import { isColumn, type ResolvedField } from './registry.js';
import { checkPeriodCompanyValueWrite, type CompanyWriteSnapshot } from '../policy/guards.js';

export async function companyForValues(env: EnvImpl): Promise<number> {
  if (env.forbidCompanyValues) throw new ValidationError('Company-dependent fields are unavailable in stored computations and constraints');
  // sudo retains the initiating user's company selection; only uid 1 can select arbitrary existing companies.
  const company = env.uid === SUPERUSER_ID ? env.companyIds[0] : (await userSecurity(env)).valueCompanyId;
  if (!company) throw new ValidationError('Company-dependent fields require a selected or primary company');
  if (env.uid === SUPERUSER_ID) {
    const table = quoteIdent(env.registry.get('res.company').table!);
    const rows = await env.db.query({ text: `SELECT id FROM ${table} WHERE id = ANY($1::int[])`, params: [env.companyIds] });
    if (rows.length !== new Set(env.companyIds).size) throw new AccessError('A selected company is unavailable');
  }
  return company;
}

function parameter(params: unknown[], value: unknown): string {
  return `$${params.push(value)}`;
}

interface TargetVisibility {
  readonly model: ResolvedModel;
  readonly rule: Domain | null;
  readonly allowed: boolean;
}

async function targetVisibility(env: EnvImpl, field: ResolvedField): Promise<TargetVisibility> {
  const model = env.registry.get(field.comodel!);
  try {
    await checkModelAccess(env, model.name, 'read');
  } catch (error) {
    if (error instanceof AccessError) return { model, rule: null, allowed: false };
    throw error;
  }
  return { model, rule: await ruleDomain(env, model.name, 'read'), allowed: true };
}

function visibilitySql(env: EnvImpl, target: TargetVisibility, companyParam: () => string, params: unknown[], alias: string): string {
  if (!target.allowed) return 'FALSE';
  const { model, rule } = target;
  const checks: string[] = [];
  const owner = model.fields.get('company_id');
  if (model.name === 'res.company') checks.push(`${alias}.id = ${companyParam()}`);
  else if (owner) {
    if (owner.type !== 'many2one' || owner.comodel !== 'res.company' || !isColumn(owner)) {
      throw new ValidationError(`Company membership of '${model.name}' is unsupported for company-dependent relations`);
    }
    checks.push(`(${alias}.company_id IS NULL OR ${alias}.company_id = ${companyParam()})`);
  }
  if (model.def.transient && !env.su) checks.push(`${alias}.create_uid = ${parameter(params, env.uid)}`);
  if (rule) checks.push(compileDomain(env.registry, model, rule, params, alias, undefined, 'en_US'));
  return checks.length ? checks.map((check) => `(${check})`).join(' AND ') : 'TRUE';
}

export async function companyColumns(env: EnvImpl, owner: ResolvedModel, fields: readonly ResolvedField[]): Promise<CompanyColumnResolver> {
  const company = await companyForValues(env);
  const targets = new Map<string, TargetVisibility>();
  for (const field of fields) {
    if (field.type === 'many2one' && !targets.has(field.comodel!)) {
      targets.set(field.comodel!, await targetVisibility(env, field));
    }
  }
  return (field, alias, params) => {
    const target = field.type === 'many2one' ? targets.get(field.comodel!) : undefined;
    if (target && !target.allowed) return 'NULL::integer';
    const table = quoteIdent(companyValueTableName(owner.table!, field.name));
    const companyParam = `${parameter(params, company)}::integer`;
    const fallback = `${parameter(params, field.default ?? null)}::${columnType(field)}`;
    // A missing row falls back; NULL in a row is a value in its own right.
    const value = `(SELECT CASE WHEN cv.record_id IS NULL THEN ${fallback} ELSE cv.value END
      FROM (SELECT 1) seed LEFT JOIN ${table} cv ON cv.record_id = ${alias}.id AND cv.company_id = ${companyParam})`;
    if (!target) return value;
    const scope = visibilitySql(env, target, () => companyParam, params, 'cv_target');
    return `(SELECT cv_target.id FROM ${quoteIdent(target.model.table!)} cv_target
      WHERE cv_target.id = ${value} AND (${scope}))`;
  };
}

/** Only direct leaves are supported. Compiler validation also rejects nested company-field paths. */
export async function companyDomainColumns(env: EnvImpl, model: ResolvedModel, domain: Domain): Promise<CompanyColumnResolver | undefined> {
  if (!model.companyDependentFields?.size || !Array.isArray(domain)) return undefined;
  const fields = new Map<string, ResolvedField>();
  for (const term of domain) {
    if (!Array.isArray(term)) continue;
    const field = model.companyDependentFields.get(term[0]);
    if (field) fields.set(field.name, field);
  }
  if (!fields.size) return undefined;
  const hidden = await hiddenFields(env, model.name);
  for (const name of fields.keys()) if (hidden.has(name)) throw new AccessError(`Field '${model.name}.${name}' is restricted`);
  return companyColumns(env, model, [...fields.values()]);
}

export async function writeCompanyValues(
  env: EnvImpl, owner: ResolvedModel, ids: readonly number[], values: ReadonlyMap<ResolvedField, unknown>,
  op: 'create' | 'write' = 'write', snapshot?: CompanyWriteSnapshot,
): Promise<void> {
  if (!ids.length) return;
  if (!values.size) {
    if (snapshot) await checkPeriodCompanyValueWrite(env, owner.name, ids, undefined, op, snapshot);
    return;
  }
  const company = await companyForValues(env);
  await checkPeriodCompanyValueWrite(env, owner.name, ids, company, op, snapshot);
  for (const [field, value] of [...values].sort(([a], [b]) => a.name.localeCompare(b.name))) {
    if (field.type === 'many2one' && value !== null) {
      const target = await targetVisibility(env, field);
      if (!target.allowed) throw new AccessError(`Target of '${field.name}' is unavailable in the selected company`);
      const params = [value];
      const scope = visibilitySql(env, target, () => `${parameter(params, company)}::integer`, params, 't');
      // Hold the target row stable against concurrent deletes and ownership changes until commit.
      const rows = await env.db.query({
        text: `SELECT t.id FROM ${quoteIdent(target.model.table!)} t WHERE t.id=$1 AND (${scope}) FOR SHARE OF t`, params,
      });
      if (!rows.length) throw new AccessError(`Target of '${field.name}' is unavailable in the selected company`);
    }
    const table = quoteIdent(companyValueTableName(owner.table!, field.name));
    await env.db.query({
      text: `INSERT INTO ${table}(record_id, company_id, value)
        SELECT id, $2::integer, $3::${columnType(field)} FROM unnest($1::integer[]) AS records(id) ORDER BY id
        ON CONFLICT (record_id, company_id) DO UPDATE SET value = EXCLUDED.value`,
      params: [[...ids], company, value],
    });
  }
}
