import { inject } from 'vitest';
import { authE10Suite } from '../auth-e10.suite';

const url = inject('pgUrl' as never) as string | null;
if (!url) throw new Error('Requires isolated PostgreSQL test setup');
authE10Suite(url);
