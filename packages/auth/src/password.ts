import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { ValidationError } from '@repo/errors';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const SALT_BYTES = 16;

function deriveScrypt(
  input: string,
  salt: Buffer,
  options: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(input, salt, KEY_LEN, options, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

function applyPepper(password: string, pepper: string): string {
  return createHmac('sha256', pepper).update(password, 'utf8').digest('hex');
}

/**
 * Hashes a user password with HMAC-SHA256 pepper + scrypt (`scrypt$N$r$p$saltHex$keyHex`).
 */
export async function hashPassword(password: string, pepper: string): Promise<string> {
  if (password.length < 8) {
    throw new ValidationError('Password must be at least 8 characters');
  }
  if (pepper.length < 16) {
    throw new ValidationError('Password pepper must be at least 16 characters');
  }

  const salt = randomBytes(SALT_BYTES);
  const prehashed = applyPepper(password, pepper);
  const derived = await deriveScrypt(prehashed, salt, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });

  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Verifies a plaintext password against a stored scrypt hash in constant time.
 */
export async function verifyPassword(
  password: string,
  storedHash: string | null | undefined,
  pepper: string,
): Promise<boolean> {
  if (!storedHash || !password || !pepper) {
    return false;
  }

  const parts = storedHash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const expectedHex = parts[5];

  if (
    !Number.isInteger(n) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    !saltHex ||
    !expectedHex
  ) {
    return false;
  }

  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  if (salt.length === 0 || expected.length !== KEY_LEN) {
    return false;
  }

  try {
    const prehashed = applyPepper(password, pepper);
    const actual = await deriveScrypt(prehashed, salt, { N: n, r, p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
