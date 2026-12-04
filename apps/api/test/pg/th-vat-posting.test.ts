import { describe, inject, it } from 'vitest';
import { thVatPostingSuite } from '../th-vat-posting.suite';

const url = inject('pgUrl' as never) as string | null | undefined;
if (url) thVatPostingSuite(url);
else describe.skip('Thai VAT posting on PostgreSQL', () => {
  it('needs a PostgreSQL server', () => undefined);
});
