import { isColumn } from './registry.js';
import type { ResolvedModel } from '../contracts/index.js';

/**
 * The boolean field that archives a record: the field the ORM filters on (`= true`) unless the caller passes
 * `activeTest: false` or already filters on it. A model's own `activeField` wins when it names a plain stored boolean
 * (not computed, not company-dependent). Otherwise a stored boolean column called `active` keeps working as before, so
 * module models and any model that has not opted in behave exactly as they always did. `null` means the model has no
 * archive flag and nothing is filtered.
 */
export function activeFieldOf(meta: ResolvedModel): string | null {
  const own = meta.def.activeField;
  if (own) {
    const f = meta.fields.get(own);
    if (f && f.type === 'boolean' && isColumn(f) && !f.compute && !f.computeExpr && !f.related) return own;
  }
  const legacy = meta.fields.get('active');
  return legacy?.type === 'boolean' && isColumn(legacy) ? 'active' : null;
}
