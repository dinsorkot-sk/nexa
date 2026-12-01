import { AccessError, ValidationError, type TenantHandle } from '../contracts/index.js';
import { SUPERUSER_ID } from './env.js';

const VACUUM_BATCH_SIZE = 250;

/** Remove up to one batch per transient model, locking rows before running ORM deletion hooks. */
export async function vacuumTransientModels(handle: TenantHandle, before: Date): Promise<number> {
  if (!(before instanceof Date) || !Number.isFinite(before.getTime())) {
    throw new ValidationError('Vacuum requires a valid cutoff');
  }
  const env = handle.env({ uid: SUPERUSER_ID, context: { activeTest: false } });
  if (!env.su) throw new AccessError('Only the superuser can vacuum transient records');
  const cutoff = before.toISOString();
  let removed = 0;
  for (const model of handle.registry.models.values()) {
    if (!model.table || !model.def.transient) continue;
    removed += await env.transaction(async (tx) => {
      const expired = await tx.model(model.name).searchLocked([['write_date', '<', cutoff]], {
        limit: VACUUM_BATCH_SIZE, order: 'write_date asc, id asc',
      });
      await expired.unlink();
      return expired.ids.length;
    });
  }
  return removed;
}
