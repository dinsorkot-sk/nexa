/**
 * Generic pack and UI suites (ui/buttons, pack menus, pack views, Studio menus) against real PostgreSQL (run with
 * vitest.pg.config.ts); skipped otherwise. The suites share this one file: every suite opens a fresh tenant, and one
 * more parallel file starves the shared embedded server (the slow files then time out).
 */
import { describe, inject, it } from 'vitest';
import { packMenusSuite } from '../pack-menus.suite';
import { packViewsSuite } from '../pack-views.suite';
import { studioMenuSuite } from '../studio-menu.suite';
import { uiButtonsSuite } from '../ui-buttons.suite';

const url = inject('pgUrl' as never) as string | null | undefined;

if (url) {
  uiButtonsSuite(url);
  packMenusSuite(url);
  packViewsSuite(url);
  studioMenuSuite(url);
} else {
  describe.skip('real PostgreSQL ui/buttons, pack menus, pack views and Studio menus (run with vitest.pg.config.ts)', () => {
    it('needs a PostgreSQL server', () => undefined);
  });
}
