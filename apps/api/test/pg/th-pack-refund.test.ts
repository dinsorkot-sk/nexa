/** The Thai starter pack credit-note cap against real PostgreSQL (run with vitest.pg.config.ts); skipped otherwise. */
import { describe, inject, it } from 'vitest';
import { thPackRefundSuite } from '../th-pack-refund.suite';

const url = inject('pgUrl' as never) as string | null | undefined;

if (url) thPackRefundSuite(url);
else {
  describe.skip('real PostgreSQL Thai pack credit-note cap (run with vitest.pg.config.ts)', () => {
    it('needs a PostgreSQL server', () => undefined);
  });
}
