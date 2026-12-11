import { describe, expect, it } from 'vitest';
import {
  archiveFieldOf, archiveValues, isArchivedRow, readFieldsWithFlag, showArchivedContext, withoutArchiveFlag,
} from '../app/composables/useArchive';

describe('archive helpers', () => {
  it('finds the flag only from the archive marker of fields_get, never from a field name', () => {
    expect(archiveFieldOf({ x_name: { type: 'char' }, x_flag: { type: 'boolean', archive: true } })).toBe('x_flag');
    // a boolean called active or x_active is not the flag unless fields_get says so
    expect(archiveFieldOf({ active: { type: 'boolean' }, x_active: { type: 'boolean', archive: false } })).toBeNull();
    expect(archiveFieldOf({})).toBeNull();
  });

  it('marks a row archived when its flag is false or NULL, and leaves rows that did not carry the flag alone', () => {
    expect(isArchivedRow({ id: 1, x_flag: false }, 'x_flag')).toBe(true);
    expect(isArchivedRow({ id: 1, x_flag: null }, 'x_flag')).toBe(true);
    expect(isArchivedRow({ id: 1, x_flag: true }, 'x_flag')).toBe(false);
    expect(isArchivedRow({ id: 1 }, 'x_flag')).toBe(false);
    expect(isArchivedRow({ id: 1, x_flag: false }, null)).toBe(false);
  });

  it('asks for archived rows only when the toggle is on', () => {
    expect(showArchivedContext(true)).toEqual({ activeTest: false });
    expect(showArchivedContext(false)).toBeUndefined();
  });

  it('adds the flag to a list read once, and not for a model without one', () => {
    expect(readFieldsWithFlag(['x_name'], 'x_flag')).toEqual(['x_name', 'x_flag']);
    expect(readFieldsWithFlag(['x_name', 'x_flag'], 'x_flag')).toEqual(['x_name', 'x_flag']);
    expect(readFieldsWithFlag(['x_name'], null)).toEqual(['x_name']);
  });

  it('writes false to archive and true to unarchive', () => {
    expect(archiveValues('x_flag', true)).toEqual({ x_flag: false });
    expect(archiveValues('x_flag', false)).toEqual({ x_flag: true });
  });

  it('keeps the flag out of a form save payload without touching the other fields', () => {
    const payload = { x_name: 'A', x_flag: true, x_qty: 2 };
    expect(withoutArchiveFlag(payload, 'x_flag')).toEqual({ x_name: 'A', x_qty: 2 });
    expect(payload).toEqual({ x_name: 'A', x_flag: true, x_qty: 2 });
    expect(withoutArchiveFlag(payload, null)).toEqual(payload);
  });
});
