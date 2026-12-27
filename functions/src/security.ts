import crypto from 'node:crypto';

export const DEFAULT_MAX_HOUSE_RADIUS_METERS = 150;
export const MAX_GPS_ACCURACY_TOLERANCE_METERS = 50;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_JOIN_ATTEMPTS = 5;
export const HOUSE_JOIN_FAIL_WINDOW_MS = 60 * 60 * 1000;
export const HOUSE_JOIN_FAIL_MAX_ATTEMPTS = 20;
export const DAILY_HOUSE_RESEARCH_LIMIT = 30;
export const MAX_HOUSES_PER_USER = 10;

const EARTH_RADIUS_METERS = 6_371_000;

export function resolveMaxHouseRadiusMeters(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
    return DEFAULT_MAX_HOUSE_RADIUS_METERS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_HOUSE_RADIUS_METERS;
}

export function effectiveHouseRadiusMeters(
  accuracyMeters?: unknown,
  baseMeters: number = DEFAULT_MAX_HOUSE_RADIUS_METERS
): number {
  const num = typeof accuracyMeters === 'number' ? accuracyMeters : Number(accuracyMeters);
  if (!Number.isFinite(num) || num <= 0) {
    return baseMeters;
  }
  const tolerance = Math.max(0, Math.min(MAX_GPS_ACCURACY_TOLERANCE_METERS, num));
  return baseMeters + tolerance;
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function isValidLatitude(value: number): boolean {
  return Number.isFinite(value) && value >= -90 && value <= 90;
}

export function isValidLongitude(value: number): boolean {
  return Number.isFinite(value) && value >= -180 && value <= 180;
}

/**
 * Great-circle Haversine distance in meters between two WGS84 coordinates.
 */
export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  if (
    !isValidLatitude(lat1) ||
    !isValidLongitude(lng1) ||
    !isValidLatitude(lat2) ||
    !isValidLongitude(lng2)
  ) {
    return Number.POSITIVE_INFINITY;
  }

  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const rLat1 = toRadians(lat1);
  const rLat2 = toRadians(lat2);

  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);

  const a =
    sinHalfLat * sinHalfLat +
    Math.cos(rLat1) * Math.cos(rLat2) * sinHalfLng * sinHalfLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));

  return EARTH_RADIUS_METERS * c;
}

export function isWithinHouseProximity(
  anchorLat: number,
  anchorLng: number,
  userLat: number,
  userLng: number,
  maxMeters: number = DEFAULT_MAX_HOUSE_RADIUS_METERS
): boolean {
  return haversineDistanceMeters(anchorLat, anchorLng, userLat, userLng) <= maxMeters;
}

/**
 * Cryptographically uniform 6-digit house join code ("000000"–"999999").
 */
export function generateSixDigitCode(): string {
  const value = crypto.randomInt(0, 1_000_000);
  return value.toString().padStart(6, '0');
}

export function normalizeSixDigitCode(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6);
}

export function isValidSixDigitCode(code: string): boolean {
  return /^\d{6}$/.test(code);
}

export function createSaltHex(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function hashHouseCode(code: string, salt: string): string {
  return crypto.scryptSync(code, salt, 32).toString('hex');
}

export function verifyHouseCode(
  candidateCode: string,
  salt: string,
  expectedHashHex: string
): boolean {
  if (!isValidSixDigitCode(candidateCode) || !salt || !expectedHashHex) {
    return false;
  }
  const actualBuf = Buffer.from(hashHouseCode(candidateCode, salt), 'hex');
  const expectedBuf = Buffer.from(expectedHashHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Deterministic server-side HMAC lookup key so `joinHouse` can locate candidate
 * house secrets by 6-digit code without exposing street addresses or letting
 * clients enumerate houses.
 */
export function computeCodeLookupKey(code: string, pepper: string): string {
  return crypto.createHmac('sha256', pepper).update(code).digest('hex');
}

function deriveCodeEncryptionKey(pepper: string): Buffer {
  return crypto.createHash('sha256').update(`house-code-aes-v1:${pepper}`).digest();
}

/**
 * Encrypts a 6-digit house code with AES-256-GCM so authorized family members
 * within 150 meters can retrieve it after reloading without storing plaintext.
 */
export function encryptHouseCode(code: string, pepper: string): string {
  if (!isValidSixDigitCode(code)) {
    throw new Error('House code must be exactly 6 digits.');
  }
  const key = deriveCodeEncryptionKey(pepper);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function buildHouseCodeSecretFields(sixDigitCode: string, pepper: string): {
  codeSalt: string;
  codeHash: string;
  codeLookupKey: string;
  encryptedCode: string;
} {
  const codeSalt = createSaltHex();
  return {
    codeSalt,
    codeHash: hashHouseCode(sixDigitCode, codeSalt),
    codeLookupKey: computeCodeLookupKey(sixDigitCode, pepper),
    encryptedCode: encryptHouseCode(sixDigitCode, pepper),
  };
}

export function decryptHouseCode(encrypted: string, pepper: string): string | null {
  if (typeof encrypted !== 'string' || !pepper) {
    return null;
  }
  const parts = encrypted.split(':');
  if (parts.length !== 3) {
    return null;
  }
  const [ivHex, tagHex, cipherHex] = parts;
  if (
    !/^[0-9a-f]{24}$/i.test(ivHex) ||
    !/^[0-9a-f]{32}$/i.test(tagHex) ||
    !/^[0-9a-f]+$/i.test(cipherHex)
  ) {
    return null;
  }
  try {
    const key = deriveCodeEncryptionKey(pepper);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(cipherHex, 'hex')),
      decipher.final(),
    ]).toString('utf8');
    return isValidSixDigitCode(decrypted) ? decrypted : null;
  } catch {
    return null;
  }
}

/**
 * Extracts a Cloud Storage object path strictly scoped to `houses/${expectedHouseId}/treasures/`.
 * Returns null for non-Storage URLs, cross-house URLs, or traversal attempts.
 */
export function extractHouseTreasureStoragePath(
  downloadUrl: string,
  expectedHouseId: string,
  options?: {
    expectedBucket?: string;
    allowEmulator?: boolean;
  }
): string | null {
  if (!downloadUrl || !expectedHouseId || expectedHouseId.includes('/')) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(downloadUrl);
  } catch {
    return null;
  }

  const isEmulatorHost =
    options?.allowEmulator === true &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');

  const isStandardStorageHost =
    parsed.protocol === 'https:' &&
    (parsed.hostname === 'firebasestorage.googleapis.com' ||
      parsed.hostname === 'storage.googleapis.com');

  if (!isStandardStorageHost && !isEmulatorHost) {
    return null;
  }

  let decoded: string;
  const marker = '/o/';
  const idx = parsed.pathname.indexOf(marker);
  if (idx >= 0) {
    if (options?.expectedBucket) {
      const expectedPrefixEncoded = `/v0/b/${encodeURIComponent(options.expectedBucket)}/o/`;
      const expectedPrefixRaw = `/v0/b/${options.expectedBucket}/o/`;
      if (
        !parsed.pathname.startsWith(expectedPrefixEncoded) &&
        !parsed.pathname.startsWith(expectedPrefixRaw)
      ) {
        return null;
      }
    }
    const encodedPath = parsed.pathname.slice(idx + marker.length);
    if (!encodedPath) {
      return null;
    }
    try {
      decoded = decodeURIComponent(encodedPath);
    } catch {
      return null;
    }
  } else if (
    parsed.hostname === 'storage.googleapis.com' &&
    options?.expectedBucket &&
    parsed.pathname.startsWith(`/${options.expectedBucket}/`)
  ) {
    const rawPath = parsed.pathname.slice(options.expectedBucket.length + 2);
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const requiredPrefix = `houses/${expectedHouseId}/treasures/`;
  if (
    !decoded.startsWith(requiredPrefix) ||
    decoded.length <= requiredPrefix.length ||
    decoded.includes('..') ||
    decoded.includes('\\')
  ) {
    return null;
  }
  return decoded;
}

export interface RateLimitResult {
  allowed: boolean;
  remainingAttempts: number;
  retryAfterSeconds: number;
  prunedAttempts: number[];
}

export function evaluateRateLimit(
  attempts: number[],
  nowMs: number,
  windowMs: number = DEFAULT_RATE_LIMIT_WINDOW_MS,
  maxAttempts: number = DEFAULT_MAX_JOIN_ATTEMPTS
): RateLimitResult {
  const cutoff = nowMs - windowMs;
  const prunedAttempts = attempts.filter((ts) => Number.isFinite(ts) && ts > cutoff);

  if (prunedAttempts.length >= maxAttempts) {
    const oldest = Math.min(...prunedAttempts);
    const retryAfterMs = Math.max(0, oldest + windowMs - nowMs);
    return {
      allowed: false,
      remainingAttempts: 0,
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      prunedAttempts,
    };
  }

  return {
    allowed: true,
    remainingAttempts: Math.max(0, maxAttempts - prunedAttempts.length),
    retryAfterSeconds: 0,
    prunedAttempts,
  };
}
