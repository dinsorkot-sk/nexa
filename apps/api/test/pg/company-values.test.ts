import { describe, inject, it } from 'vitest';
import { companyValuesSuite } from '../company-values.suite';

const url = inject('pgUrl' as never) as string | null;
if (url) companyValuesSuite(url);
else describe.skip('company-dependent fields over PostgreSQL', () => { it('requires the PostgreSQL config', () => {}); });
