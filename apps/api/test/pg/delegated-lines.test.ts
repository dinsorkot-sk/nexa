import { describe, inject, it } from 'vitest';
import { delegatedLinesSuite } from '../delegated-lines.suite';

const url = inject('pgUrl' as never) as string | null;
if (url) delegatedLinesSuite(url);
else describe.skip('delegated line versions on PostgreSQL', () => { it('requires the PostgreSQL config', () => {}); });
