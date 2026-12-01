import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_MS = 30_000;

/** New Authenticator seed. Display the Base32 encoding only during enrollment. */
export function generateTotpSeed(): Buffer {
  return randomBytes(20);
}

export function encodeTotpSeed(seed: Uint8Array): string {
  let pending = 0;
  let bits = 0;
  let encoded = '';
  for (const byte of seed) {
    pending = (pending << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += BASE32[(pending >>> bits) & 31];
    }
  }
  if (bits) encoded += BASE32[(pending << (5 - bits)) & 31];
  return encoded;
}

function stepAt(timeMs: number): number {
  if (!Number.isSafeInteger(timeMs) || timeMs < 0) throw new RangeError('Invalid TOTP time');
  return Math.floor(timeMs / TOTP_STEP_MS);
}

function codeAt(seed: Uint8Array, step: number, digits: 6 | 8, algorithm: 'sha1' | 'sha256' | 'sha512'): string {
  if (seed.byteLength < 16 || seed.byteLength > 64) throw new RangeError('Invalid TOTP seed length');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac(algorithm, seed).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  return ((mac.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits)).toString().padStart(digits, '0');
}

/** Interoperability/reference generator. Authenticator verification always uses six SHA-1 digits. */
export function generateTotp(
  seed: Uint8Array, timeMs: number, digits: 6 | 8 = 6, algorithm: 'sha1' | 'sha256' | 'sha512' = 'sha1',
): string {
  return codeAt(seed, stepAt(timeMs), digits, algorithm);
}

/** Match the current step or one step of clock skew in either direction. Persist the matched step atomically. */
export function matchTotpStep(seed: Uint8Array, code: string, timeMs: number): number | null {
  const current = stepAt(timeMs);
  if (!/^[0-9]{6}$/.test(code) || code.length !== 6) return null;
  const supplied = Buffer.from(code, 'ascii');
  let match: number | null = null;
  for (const step of [current, current - 1, current + 1]) {
    if (step < 0) continue;
    const expected = Buffer.from(codeAt(seed, step, 6, 'sha1'), 'ascii');
    if (timingSafeEqual(expected, supplied)) match ??= step;
  }
  return match;
}
