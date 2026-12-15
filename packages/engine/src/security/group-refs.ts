import { ValidationError, type Registry, type SqlDriver } from '../contracts/index.js';

/**
 * Many2many group sets where an empty set means "unrestricted". Deleting a group would silently drop
 * its relation rows (ON DELETE CASCADE) and could leave such a record open to everyone, so a referenced
 * group cannot be deleted: remove it from these records first (fail closed).
 */
const GROUP_RESTRICTED: readonly { model: string; field: string; label: string }[] = [
  { model: 'ir.button', field: 'group_ids', label: 'buttons' },
];

export async function assertGroupsUnreferenced(db: SqlDriver, registry: Registry, model: string, ids: readonly number[]): Promise<void> {
  if (model !== 'res.groups' || ids.length === 0) return;
  // FOR UPDATE conflicts with the KEY SHARE lock a concurrent relation insert takes on the group row,
  // so links committed by such a transaction are visible to the checks below (no cascade race).
  await db.query({ text: 'SELECT id FROM res_groups WHERE id = ANY($1) ORDER BY id FOR UPDATE', params: [[...ids]] });
  for (const ref of GROUP_RESTRICTED) {
    const field = registry.models.get(ref.model)?.fields.get(ref.field);
    if (field?.type !== 'many2many' || !field.relationTable || !field.column2) continue;
    const [exists] = await db.query<{ t: string | null }>({ text: 'SELECT to_regclass($1)::text AS t', params: [field.relationTable] });
    if (!exists?.t) continue;
    const rows = await db.query<{ n: number }>({
      text: `SELECT count(*)::int AS n FROM "${field.relationTable}" WHERE "${field.column2}" = ANY($1)`,
      params: [[...ids]],
    });
    if ((rows[0]?.n ?? 0) > 0) {
      throw new ValidationError(`Cannot delete a group still used to restrict ${ref.label}; remove it from those ${ref.label} first`);
    }
  }
}
