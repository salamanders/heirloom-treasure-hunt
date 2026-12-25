import { describe, expect, it } from 'vitest';
import {
  computeCodeLookupKey,
  createSaltHex,
  decryptHouseCode,
  effectiveHouseRadiusMeters,
  encryptHouseCode,
  evaluateRateLimit,
  extractHouseTreasureStoragePath,
  generateSixDigitCode,
  haversineDistanceMeters,
  hashHouseCode,
  isWithinHouseProximity,
  resolveMaxHouseRadiusMeters,
  verifyHouseCode,
} from '../../functions/src/security';
import { sanitizeGroundingSources } from '../../functions/src/treasureRules';
import { extractJoinedAtIso } from '../services/houseService';

describe('Zero-neighbor-peeking vault security helpers', () => {
  const houseLat = 37.774929;
  const houseLng = -122.419416;

  it('allows family standing inside or beside the house (12m <= 150m)', () => {
    const insideLat = 37.77501;
    const insideLng = -122.41935;
    const distance = haversineDistanceMeters(houseLat, houseLng, insideLat, insideLng);
    expect(distance).toBeLessThan(20);
    expect(isWithinHouseProximity(houseLat, houseLng, insideLat, insideLng, 150)).toBe(true);
  });

  it('blocks neighbors down the street (> 150m away)', () => {
    const neighborLat = 37.77685;
    const neighborLng = -122.41825;
    const distance = haversineDistanceMeters(houseLat, houseLng, neighborLat, neighborLng);
    expect(distance).toBeGreaterThan(200);
    expect(isWithinHouseProximity(houseLat, houseLng, neighborLat, neighborLng, 150)).toBe(false);
  });

  it('caps GPS accuracy tolerance at 50 meters and honors stored maxRadiusMeters', () => {
    expect(effectiveHouseRadiusMeters(undefined)).toBe(150);
    expect(effectiveHouseRadiusMeters(-10)).toBe(150);
    expect(effectiveHouseRadiusMeters(32)).toBe(182);
    expect(effectiveHouseRadiusMeters(500)).toBe(200);
    expect(effectiveHouseRadiusMeters(Number.NaN)).toBe(150);

    expect(resolveMaxHouseRadiusMeters(220)).toBe(220);
    expect(effectiveHouseRadiusMeters(30, resolveMaxHouseRadiusMeters(220))).toBe(250);
    expect(resolveMaxHouseRadiusMeters(undefined)).toBe(150);
    expect(resolveMaxHouseRadiusMeters(0)).toBe(150);
  });

  it('extracts stored Firestore joinedAt timestamps instead of fabricating current time', () => {
    const fixedDate = new Date('2026-12-20T15:30:00.000Z');
    expect(extractJoinedAtIso({ toDate: () => fixedDate })).toBe('2026-12-20T15:30:00.000Z');
    expect(extractJoinedAtIso('2026-12-20T15:30:00.000Z')).toBe('2026-12-20T15:30:00.000Z');
    expect(extractJoinedAtIso(undefined)).toBe('');
  });

  it('hashes and verifies 6-digit house codes with constant-time comparison', () => {
    const code = generateSixDigitCode();
    expect(code).toMatch(/^\d{6}$/);
    const salt = createSaltHex();
    const hash = hashHouseCode(code, salt);
    expect(verifyHouseCode(code, salt, hash)).toBe(true);
    expect(verifyHouseCode(code === '000000' ? '111111' : '000000', salt, hash)).toBe(false);
    expect(computeCodeLookupKey(code, 'pepper')).not.toBe(code);
  });

  it('blocks brute-force guessing after 5 attempts within 15 minutes', () => {
    const now = 1_700_000_000_000;
    const fiveRecent = [now - 60_000, now - 50_000, now - 40_000, now - 30_000, now - 20_000];
    const blocked = evaluateRateLimit(fiveRecent, now);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    const oldAttempts = [now - 20 * 60_000, now - 19 * 60_000, now - 18 * 60_000, now - 17 * 60_000, now - 16 * 60_000];
    const allowedAgain = evaluateRateLimit(oldAttempts, now);
    expect(allowedAgain.allowed).toBe(true);
    expect(allowedAgain.remainingAttempts).toBe(5);
  });

  it('encrypts and decrypts 6-digit house codes and rejects wrong peppers or tampered ciphertext', () => {
    const pepper = 'test-pepper-at-least-16-chars';
    const encrypted = encryptHouseCode('048291', pepper);
    expect(encrypted).not.toContain('048291');
    expect(decryptHouseCode(encrypted, pepper)).toBe('048291');
    expect(decryptHouseCode(encrypted, 'different-pepper-123456')).toBeNull();
    const tampered = `${encrypted.slice(0, -1)}${encrypted.endsWith('0') ? '1' : '0'}`;
    expect(decryptHouseCode(tampered, pepper)).toBeNull();
  });

  it('extracts Storage object paths strictly scoped to the expected houseId and bucket', () => {
    const valid =
      'https://firebasestorage.googleapis.com/v0/b/example-project.firebasestorage.app/o/houses%2FhouseA%2Ftreasures%2Fabc_0.jpg?alt=media&token=123';
    expect(extractHouseTreasureStoragePath(valid, 'houseA')).toBe(
      'houses/houseA/treasures/abc_0.jpg'
    );
    expect(
      extractHouseTreasureStoragePath(valid, 'houseA', {
        expectedBucket: 'example-project.firebasestorage.app',
      })
    ).toBe('houses/houseA/treasures/abc_0.jpg');
    expect(
      extractHouseTreasureStoragePath(valid, 'houseA', {
        expectedBucket: 'other-project.firebasestorage.app',
      })
    ).toBeNull();
    expect(extractHouseTreasureStoragePath(valid, 'houseB')).toBeNull();

    const emulatorUrl =
      'http://127.0.0.1:9199/v0/b/demo-bucket/o/houses%2FhouseA%2Ftreasures%2Fu1%2Fabc_0.jpg?alt=media';
    expect(extractHouseTreasureStoragePath(emulatorUrl, 'houseA')).toBeNull();
    expect(
      extractHouseTreasureStoragePath(emulatorUrl, 'houseA', { allowEmulator: true })
    ).toBe('houses/houseA/treasures/u1/abc_0.jpg');

    const traversal =
      'https://firebasestorage.googleapis.com/v0/b/example-project.firebasestorage.app/o/houses%2FhouseA%2Ftreasures%2F..%2F..%2FhouseB%2Ftreasures%2Fabc_0.jpg?alt=media';
    expect(extractHouseTreasureStoragePath(traversal, 'houseA')).toBeNull();
    expect(extractHouseTreasureStoragePath('https://evil.example/o/houses%2FhouseA%2Ftreasures%2Fabc.jpg', 'houseA')).toBeNull();
  });

  it('sanitizes groundingSources to unique HTTPS links with bounded title and URL lengths', () => {
    const cleaned = sanitizeGroundingSources([
      { title: 'Museum Archive', url: 'https://museum.example/item/1' },
      { title: 'Duplicate', url: 'https://museum.example/item/1' },
      { title: 'Bad JS', url: 'javascript:alert(1)' },
      { title: 'Plain HTTP', url: 'http://insecure.example/item' },
      { title: 'Data URL', url: 'data:text/html,hi' },
      { title: '', url: 'https://history.example/entry' },
      { title: 'Too long', url: `https://example.com/${'a'.repeat(500)}` },
      { title: 'A'.repeat(260), url: 'https://craft.example/guide' },
    ]);
    expect(cleaned).toEqual([
      { title: 'Museum Archive', url: 'https://museum.example/item/1' },
      { title: 'history.example', url: 'https://history.example/entry' },
      { title: 'A'.repeat(200), url: 'https://craft.example/guide' },
    ]);
    expect(sanitizeGroundingSources('not-an-array')).toEqual([]);
  });
});
