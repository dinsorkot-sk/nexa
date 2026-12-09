import { describe, expect, it } from 'vitest';
import { studioField } from '../src/engine/studio-ops';

// PR #74 N1: the option is lockAfterCreate. The misspelt key must fail the pack or Studio write, not be dropped silently.
describe('lockAfterCreate option spelling', () => {
  const base = { model: 'x.doc', name: 'x_link', type: 'many2one', comodel: 'x.order' };

  it('accepts lockAfterCreate', () => {
    expect(studioField.safeParse({ ...base, lockAfterCreate: true }).success).toBe(true);
  });

  it('refuses lock_after_create instead of stripping it', () => {
    const parsed = studioField.safeParse({ ...base, lock_after_create: true });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues ?? [])).toContain('Use lockAfterCreate');
  });
});
