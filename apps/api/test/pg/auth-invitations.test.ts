import { inject } from 'vitest';
import { authInvitationsSuite } from '../auth-invitations.suite';

const url = inject('pgUrl' as never) as string | null;
if (!url) throw new Error('Requires isolated PostgreSQL test setup');
authInvitationsSuite(url);
