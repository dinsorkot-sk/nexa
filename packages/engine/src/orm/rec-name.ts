import type { ResolvedModel } from '../contracts/index.js';

/**
 * The field that names a record: the display name and the field `name_search` looks in. A model's own `recName` wins,
 * then a `name` field. A custom (no-code) model with no `name` falls back to a stored text field called `x_name`, so a
 * model built in Studio can be picked by name without any setting. Module models never take the `x_name` fallback, so
 * their behavior does not change when an administrator adds a custom field to them. `null` means the record has no name.
 */
export function recNameField(meta: ResolvedModel): string | null {
  // a stored recName that names a field the model no longer has (damaged metadata) is ignored, not trusted
  if (meta.def.recName && meta.fields.has(meta.def.recName)) return meta.def.recName;
  if (meta.fields.has('name')) return 'name';
  if (meta.def.origin === 'custom') {
    const f = meta.fields.get('x_name');
    if (f && (f.type === 'char' || f.type === 'text') && f.store !== false) return 'x_name';
  }
  return null;
}
