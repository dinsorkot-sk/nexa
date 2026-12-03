import { describe, inject, it } from 'vitest';
import { b2SalesCashSuite } from '../b2-sales-cash.suite';

const url = inject('pgUrl' as never) as string | null | undefined;

if (url) b2SalesCashSuite(url);
else describe.skip('B2.1 real PostgreSQL sales-to-cash (run with vitest.pg.config.ts)', () => {
  it('needs a PostgreSQL server', () => undefined);
});
