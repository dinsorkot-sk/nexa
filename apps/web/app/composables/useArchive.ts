// Generic archive support for the record list and form. A model opts in through its metadata and `fields_get` marks the flag
// field with `archive: true`, so nothing here names a model or a field.

/** `fields_get` description of one field; only the part archiving reads. */
interface ArchiveFlagMeta {
  archive?: boolean;
}

type Row = Record<string, unknown>;

/** Name of the archive flag field of a model, or null when the model does not archive. */
export function archiveFieldOf(fields: Record<string, object>): string | null {
  for (const [name, meta] of Object.entries(fields)) {
    if ((meta as ArchiveFlagMeta).archive === true) return name;
  }
  return null;
}

/**
 * A row is archived when its flag was read and is not true (a NULL flag hides the row from the default list, so it counts).
 * A row that did not carry the flag at all is not marked: the page then does not know.
 */
export function isArchivedRow(row: Row, flag: string | null): boolean {
  if (!flag || !(flag in row)) return false;
  return row[flag] !== true;
}

/** Request `context` that makes a search return archived rows too; no context at all for the default (active only) list. */
export function showArchivedContext(show: boolean): { activeTest: false } | undefined {
  return show ? { activeTest: false } : undefined;
}

/** Field names a list read has to ask for: the shown columns plus the flag, so archived rows can be marked. */
export function readFieldsWithFlag(fields: string[], flag: string | null): string[] {
  return flag && !fields.includes(flag) ? [...fields, flag] : fields;
}

/** Values that archive (`true`) or unarchive (`false`) a record: the flag is the "active" state, so archiving writes false. */
export function archiveValues(flag: string, archived: boolean): Record<string, boolean> {
  return { [flag]: !archived };
}

/** A form save must never send the flag: a stale form would otherwise flip the archive state. */
export function withoutArchiveFlag(payload: Row, flag: string | null): Row {
  if (!flag || !(flag in payload)) return payload;
  const rest = { ...payload };
  delete rest[flag];
  return rest;
}

export function useArchive() {
  const api = useApi();

  /** Archive or unarchive records through an ordinary write, so access rights and record rules apply as for any edit. */
  async function setArchived(model: string, flag: string, ids: number[], archived: boolean): Promise<void> {
    await api.post(`/model/${model}/write`, { ids, values: archiveValues(flag, archived) });
  }

  return { setArchived };
}
