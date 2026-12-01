import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { EncryptedTrackerEnvelopeSchema, type EncryptedTrackerEnvelope } from '@repo/types';

/**
 * Computes a deterministic 64-char hex HMAC-SHA256 hash of a raw per-bus tracker credential token.
 */
export function hashTrackerToken(rawToken: string, pepper: string): string {
  return createHmac('sha256', pepper).update(rawToken, 'utf8').digest('hex');
}

/**
 * Verifies a raw tracker credential token against its stored 64-char hex hash in constant time.
 */
export function verifyTrackerToken(
  rawToken: string,
  expectedHexHash: string,
  pepper: string,
): boolean {
  if (!rawToken || expectedHexHash.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(expectedHexHash)) {
    return false;
  }
  const actualBuf = Buffer.from(hashTrackerToken(rawToken, pepper), 'hex');
  const expectedBuf = Buffer.from(expectedHexHash, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

export interface CanonicalHmacFields {
  readonly schoolId: string;
  readonly busId: string;
  readonly deviceId: string;
  readonly idOrSeq: string;
  readonly deviceTs: string | number;
  readonly lat: number;
  readonly lng: number;
}

export function buildCanonicalSigningString(fields: CanonicalHmacFields): string {
  return [
    fields.schoolId,
    fields.busId,
    fields.deviceId,
    fields.idOrSeq,
    String(fields.deviceTs),
    fields.lat.toFixed(6),
    fields.lng.toFixed(6),
  ].join(':');
}

export function computeFrameHmac(deviceSecret: string, fields: CanonicalHmacFields): string {
  return createHmac('sha256', deviceSecret)
    .update(buildCanonicalSigningString(fields), 'utf8')
    .digest('hex');
}

export function verifyFrameHmac(
  deviceSecret: string,
  fields: CanonicalHmacFields,
  signatureHex: string,
): boolean {
  if (!signatureHex || signatureHex.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(signatureHex)) {
    return false;
  }
  const expected = Buffer.from(computeFrameHmac(deviceSecret, fields), 'hex');
  const provided = Buffer.from(signatureHex, 'hex');
  if (expected.length !== provided.length) {
    return false;
  }
  return timingSafeEqual(expected, provided);
}

function parseAes256Key(encryptionKeyHex: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(encryptionKeyHex)) {
    throw new Error('AES-256-GCM key must be a 64-character hex string (32 bytes)');
  }
  return Buffer.from(encryptionKeyHex, 'hex');
}

/**
 * Encrypts a JSON tracker payload with AES-256-GCM and optional school:bus AAD binding.
 */
export function encryptTrackerFrame(
  plaintextJson: string,
  encryptionKeyHex: string,
  metadata?: { schoolId?: string; busId?: string; deviceId?: string },
): EncryptedTrackerEnvelope {
  const key = parseAes256Key(encryptionKeyHex);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);

  if (metadata?.schoolId && metadata.busId) {
    cipher.setAAD(Buffer.from(`${metadata.schoolId}:${metadata.busId}`, 'utf8'));
  }

  const ciphertext = Buffer.concat([cipher.update(plaintextJson, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return EncryptedTrackerEnvelopeSchema.parse({
    encrypted: true,
    alg: 'AES-256-GCM',
    ...(metadata?.schoolId ? { schoolId: metadata.schoolId } : {}),
    ...(metadata?.busId ? { busId: metadata.busId } : {}),
    ...(metadata?.deviceId ? { deviceId: metadata.deviceId } : {}),
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    ciphertext: ciphertext.toString('hex'),
  });
}

/**
 * Decrypts and authenticates an AES-256-GCM tracker envelope. Returns `null` on tampering or bad key.
 */
export function decryptTrackerFrame(
  envelopeCandidate: unknown,
  encryptionKeyHex: string,
  expectedContext?: { schoolId: string; busId: string },
):
  | { ok: true; plaintext: string; envelope: EncryptedTrackerEnvelope }
  | { ok: false; reason: string } {
  const parsed = EncryptedTrackerEnvelopeSchema.safeParse(envelopeCandidate);
  if (!parsed.success) {
    return { ok: false, reason: 'Invalid encrypted tracker envelope structure' };
  }

  const env = parsed.data;
  if (expectedContext) {
    if (env.schoolId && env.schoolId !== expectedContext.schoolId) {
      return { ok: false, reason: 'Encrypted envelope schoolId mismatches transport scope' };
    }
    if (env.busId && env.busId !== expectedContext.busId) {
      return { ok: false, reason: 'Encrypted envelope busId mismatches transport scope' };
    }
  }

  const aadSchool = expectedContext?.schoolId ?? env.schoolId;
  const aadBus = expectedContext?.busId ?? env.busId;

  try {
    const key = parseAes256Key(encryptionKeyHex);
    const iv = Buffer.from(env.iv, 'hex');
    const tag = Buffer.from(env.tag, 'hex');
    const ciphertext = Buffer.from(env.ciphertext, 'hex');

    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    if (aadSchool && aadBus) {
      decipher.setAAD(Buffer.from(`${aadSchool}:${aadBus}`, 'utf8'));
    }
    decipher.setAuthTag(tag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { ok: true, plaintext: decrypted.toString('utf8'), envelope: env };
  } catch {
    return { ok: false, reason: 'AES-256-GCM authentication tag verification failed' };
  }
}
