/**
 * The Thai starter pack credit-note cap, invoice cancellation, ui/buttons, menus and lock date against real PostgreSQL (run with
 * vitest.pg.config.ts); skipped otherwise. The suites share this one file: every file applies the pack to a
 * fresh tenant, and one more parallel file starves the shared embedded server (the slow files then time out).
 */
import { describe, inject, it } from 'vitest';
import { packMenusSuite } from '../pack-menus.suite';
import { packViewsSuite } from '../pack-views.suite';
import { studioMenuSuite } from '../studio-menu.suite';
import { thPackCancelSuite } from '../th-pack-cancel.suite';
import { thPackLockSuite } from '../th-pack-lock.suite';
import { thPackRefundSuite } from '../th-pack-refund.suite';
import { thPackViewsSuite } from '../th-pack-views.suite';
import { uiButtonsSuite } from '../ui-buttons.suite';

const url = inject('pgUrl' as never) as string | null | undefined;

if (url) {
  thPackRefundSuite(url);
  thPackCancelSuite(url);
  uiButtonsSuite(url);
  packMenusSuite(url);
  thPackLockSuite(url);
  packViewsSuite(url);
  thPackViewsSuite(url);
  studioMenuSuite(url);
} else {
  describe.skip('real PostgreSQL Thai pack credit-note cap, cancellation, ui/buttons, menus and lock date (run with vitest.pg.config.ts)', () => {
    it('needs a PostgreSQL server', () => undefined);
  });
}
