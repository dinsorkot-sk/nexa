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

/** `fields_get` description of one field; only the part that decides whether a form save sends it. */
interface WriteFieldMeta {
  type?: string;
  readonly?: boolean;
  relatedOrComputed?: boolean;
}

/** Fields a form never writes, whatever their metadata says. */
const NEVER_WRITTEN = new Set(['id', 'display_name', 'write_date', 'create_date']);

/**
 * The values of a form save (create or write). The archive flag is never part of it, so a stale form cannot flip the archive
 * state; the Archive / Unarchive button is the only writer.
 */
export function buildFormPayload(
  fields: Record<string, WriteFieldMeta>,
  values: Row,
  o2mCommands: Record<string, unknown[]>,
  flag: string | null,
): Row {
  const payload: Row = {};
  for (const [key, meta] of Object.entries(fields)) {
    if (meta.readonly || meta.relatedOrComputed || NEVER_WRITTEN.has(key)) continue;
    if (meta.type === 'one2many') {
      const cmds = o2mCommands[key];
      if (cmds && cmds.length > 0) payload[key] = cmds;
      continue;
    }
    if (key in values) payload[key] = values[key];
  }
  return withoutArchiveFlag(payload, flag);
}

/** Body of a list `search_read`: `context` is added only when the model archives and the toggle is on. */
export function listReadBody<T extends object>(
  body: T,
  flag: string | null,
  showArchived: boolean,
): T & { context?: { activeTest: false } } {
  const context = showArchivedContext(showArchived && flag !== null);
  return context ? { ...body, context } : body;
}

/** Body of the matching `search_count`: it must see exactly the rows the list shows, so it gets the same context. */
export function listCountBody(
  domain: unknown[],
  flag: string | null,
  showArchived: boolean,
): { domain: unknown[]; context?: { activeTest: false } } {
  return listReadBody({ domain }, flag, showArchived);
}

/** The switch means nothing in views that do not list rows one by one (pivot, graph), so it is shown for list and kanban only. */
export function canToggleArchived(flag: string | null, view: string): boolean {
  return flag !== null && (view === 'list' || view === 'kanban');
}

export interface ArchiveButtonInput {
  archiving: boolean;
  saving: boolean;
  loading: boolean;
  buttonRunning: string | null;
  /** The form holds edits that are not saved yet. */
  unsaved: boolean;
}

/**
 * Whether the Archive / Unarchive button can be pressed. It reloads the form afterwards, which would silently drop unsaved
 * edits, so it waits for a save; `hint` is the locale key that explains why.
 */
export function archiveButtonState(input: ArchiveButtonInput): { disabled: boolean; hint: 'archive.saveFirst' | null } {
  if (input.unsaved) return { disabled: true, hint: 'archive.saveFirst' };
  const busy = input.archiving || input.saving || input.loading || input.buttonRunning !== null;
  return { disabled: busy, hint: null };
}

export function useArchive() {
  const api = useApi();

  /** Archive or unarchive records through an ordinary write, so access rights and record rules apply as for any edit. */
  async function setArchived(model: string, flag: string, ids: number[], archived: boolean): Promise<void> {
    await api.post(`/model/${model}/write`, { ids, values: archiveValues(flag, archived) });
  }

  return { setArchived };
}
