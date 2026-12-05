import { describe, inject, it } from 'vitest';
import { thPp30Suite } from '../th-pp30.suite';

const url = inject('pgUrl' as never) as string | null | undefined;
if (url) thPp30Suite(url);
else describe.skip('Thai PP.30 preparation on PostgreSQL', () => {
  it('needs a PostgreSQL server', () => undefined);
});
