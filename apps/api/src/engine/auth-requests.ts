import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

export const MAX_LOGIN_LENGTH = 120;

const password = z.string().min(1).max(1024);
const code = z.string().length(6).regex(/^[0-9]+$/);
const opaque = z.string().max(150);

export const loginRequest = z.object({
  tenant: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  login: z.string().min(1).max(MAX_LOGIN_LENGTH),
  password,
});
export const verifyRequest = z.strictObject({ challengeToken: opaque, code });
export const recoverRequest = z.strictObject({ challengeToken: opaque, recoveryCode: z.string().length(43).regex(/^[A-Za-z0-9_-]+$/) });
export const enrollRequest = z.union([
  z.strictObject({ password }),
  z.strictObject({ recoveryToken: opaque }),
]);
const confirmation = { enrollmentId: z.uuid(), code };
export const confirmRequest = z.union([
  z.strictObject({ ...confirmation, password }),
  z.strictObject({ ...confirmation, recoveryToken: opaque }),
]);

export function parseAuthRequest<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new BadRequestException('Invalid authentication request');
  return parsed.data;
}


const invitationPassword = z.string().min(12).max(1024);
const invitationProof = { password, code: code.optional() };
export const createInvitationRequest = z.strictObject({
  ...invitationProof, email: z.string().trim().max(MAX_LOGIN_LENGTH).pipe(z.email()).transform((email) => email.toLowerCase()),
  companyId: z.number().int().positive().max(2_147_483_647),
  role: z.enum(['internal', 'portal']),
});
export const manageInvitationRequest = z.strictObject(invitationProof);
export const invitationIdRequest = z.uuid();
export const acceptInvitationRequest = z.strictObject({
  invitationToken: opaque,
  name: z.string().trim().min(1).max(120),
  password: invitationPassword,
});
