import { isAppError } from '@repo/errors';

export const REDACTED_VALUE = '[REDACTED]';

const SENSITIVE_KEY_NAMES = new Set<string>([
  // Secrets & credentials
  'password',
  'passwd',
  'pass',
  'secret',
  'jwtsecret',
  'encryptionkey',
  'webhooksigningsecret',
  'apikeypepper',
  'apikey',
  'apisecret',
  'privatekey',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authorization',
  'cookie',
  'setcookie',
  'xapikey',
  'databaseurl',
  'redisurl',
  'redispassword',
  'mqttpassword',

  // School bus domain PII
  'email',
  'guardianemail',
  'driveremail',
  'phone',
  'phonenumber',
  'mobile',
  'guardianphone',
  'driverphone',
  'emergencycontact',
  'emergencyphone',
  'firstname',
  'lastname',
  'fullname',
  'studentname',
  'childname',
  'guardianname',
  'parentname',
  'drivername',
  'attendantname',
  'driverlicense',
  'licensenumber',
  'address',
  'homeaddress',
  'pickupaddress',
  'dropoffaddress',
  'streetaddress',
  'nationalid',
  'passportnumber',
  'ssn',
  'dateofbirth',
  'dob',
  'medicalnotes',
  'allergies',
]);

export const PINO_REDACT_PATHS: string[] = [
  'password',
  'secret',
  'token',
  'authorization',
  'cookie',
  'apiKey',
  'apiSecret',
  'privateKey',
  'email',
  'phone',
  'phoneNumber',
  'guardianPhone',
  'guardianEmail',
  'guardianName',
  'studentName',
  'childName',
  'driverName',
  'homeAddress',
  'pickupAddress',
  'dropoffAddress',
  '*.password',
  '*.secret',
  '*.token',
  '*.authorization',
  '*.apiKey',
  '*.email',
  '*.phone',
  '*.phoneNumber',
  '*.guardianPhone',
  '*.guardianEmail',
  '*.guardianName',
  '*.studentName',
  '*.homeAddress',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
];

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const URL_CREDENTIALS_PATTERN = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]*):([^@/\s]+)@/g;
const INTERNATIONAL_PHONE_PATTERN = /(?<![\w.-])\+[1-9](?:[\s-]?\d){6,14}(?![\w.-])/g;
const LOCAL_PHONE_PATTERN =
  /(?<![\w.-])(?:\(\d{2,4}\)\s?\d{3,4}[-\s]?\d{3,4}|0\d{2,3}[-\s]\d{3}[-\s]\d{3,4})(?![\w.-])/g;

function normalizeKeyName(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKeyName(key);
  if (SENSITIVE_KEY_NAMES.has(normalized)) {
    return true;
  }

  return (
    normalized.endsWith('password') ||
    normalized.endsWith('secret') ||
    normalized.endsWith('privatekey') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('token')
  );
}

/**
 * Masks inline PII (emails, phones) and secrets (JWTs, Bearer tokens, URL credentials) in text
 * without corrupting UUIDs, ISO-8601 timestamps, or GPS coordinates.
 */
export function redactPiiInString(input: string): string {
  return input
    .replace(URL_CREDENTIALS_PATTERN, '$1[REDACTED]@')
    .replace(JWT_PATTERN, '[REDACTED_JWT]')
    .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
    .replace(INTERNATIONAL_PHONE_PATTERN, '[REDACTED_PHONE]')
    .replace(LOCAL_PHONE_PATTERN, '[REDACTED_PHONE]');
}

const MAX_SANITIZE_DEPTH = 8;

export function sanitizeLogValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return redactPiiInString(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (typeof value !== 'object') {
    return String(value);
  }

  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[Truncated]';
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof URL) {
    const clone = new URL(value.toString());
    if (clone.username || clone.password) {
      clone.username = clone.username ? '***' : '';
      clone.password = clone.password ? '***' : '';
    }
    return clone.toString();
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (isAppError(value)) {
    const serialized = value.toJSON({ includeStack: true });
    return sanitizeLogValue(serialized, seen, depth + 1);
  }

  if (value instanceof Error) {
    const baseErr: Record<string, unknown> = {
      name: value.name,
      message: redactPiiInString(value.message),
    };
    if (value.stack !== undefined) {
      baseErr['stack'] = redactPiiInString(value.stack);
    }
    return baseErr;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, seen, depth + 1));
  }

  const sanitizedObj: Record<string, unknown> = {};
  for (const [key, entryVal] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      sanitizedObj[key] = REDACTED_VALUE;
    } else {
      sanitizedObj[key] = sanitizeLogValue(entryVal, seen, depth + 1);
    }
  }
  return sanitizedObj;
}
