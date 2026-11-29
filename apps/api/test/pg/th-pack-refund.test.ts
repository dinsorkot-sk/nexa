/**
 * The Thai starter pack credit-note cap and invoice cancellation against real PostgreSQL (run with
 * vitest.pg.config.ts); skipped otherwise. Both suites share this one file: every file applies the pack to a
 * fresh tenant, and one more parallel file starves the shared embedded server (the slow files then time out).
 */
import { describe, inject, it } from 'vitest';
import { thPackCancelSuite } from '../th-pack-cancel.suite';
import { thPackRefundSuite } from '../th-pack-refund.suite';

const url = inject('pgUrl' as never) as string | null | undefined;

if (url) {
  thPackRefundSuite(url);
  thPackCancelSuite(url);
} else {
  describe.skip('real PostgreSQL Thai pack credit-note cap and cancellation (run with vitest.pg.config.ts)', () => {
    it('needs a PostgreSQL server', () => undefined);
  });
}
