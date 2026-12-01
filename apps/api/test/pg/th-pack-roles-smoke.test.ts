/** The Thai starter pack role smoke test against real PostgreSQL (run with vitest.pg.config.ts); skipped otherwise. */
import { describe, inject, it } from 'vitest';
import { thPackRolesSuite } from '../th-pack-roles.suite';

const url = inject('pgUrl' as never) as string | null | undefined;

if (url) thPackRolesSuite(url);
else {
  describe.skip('real PostgreSQL Thai pack roles (run with vitest.pg.config.ts)', () => {
    it('needs a PostgreSQL server', () => undefined);
  });
}
