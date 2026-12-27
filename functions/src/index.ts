import crypto from 'node:crypto';
import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getDownloadURL, getStorage } from 'firebase-admin/storage';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import * as logger from 'firebase-functions/logger';
import {
  DAILY_HOUSE_RESEARCH_LIMIT,
  DEFAULT_MAX_HOUSE_RADIUS_METERS,
  HOUSE_JOIN_FAIL_MAX_ATTEMPTS,
  HOUSE_JOIN_FAIL_WINDOW_MS,
  MAX_HOUSES_PER_USER,
  buildHouseCodeSecretFields,
  computeCodeLookupKey,
  decryptHouseCode,
  effectiveHouseRadiusMeters,
  evaluateRateLimit,
  extractHouseTreasureStoragePath,
  generateSixDigitCode,
  haversineDistanceMeters,
  isValidLatitude,
  isValidLongitude,
  isValidSixDigitCode,
  normalizeSixDigitCode,
  resolveMaxHouseRadiusMeters,
  verifyHouseCode,
} from './security';
import {
  MAX_GROUNDING_SOURCES,
  MAX_UPLOAD_PHOTOS,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  mergeTreasurePhotos,
  normalizeAuthenticityStatus,
  poolAndSortPhotos,
  sanitizeGroundingSources,
} from './treasureRules';

initializeApp();
const db = getFirestore();

const HOUSE_CODE_PEPPER = defineSecret('HOUSE_CODE_PEPPER');

function requireSignedIn(auth: { uid: string; token: { name?: string; email?: string } } | undefined) {
  if (!auth?.uid) {
    throw new HttpsError(
      'unauthenticated',
      'Please sign in with your Google account first.'
    );
  }
  return {
    uid: auth.uid,
    displayName:
      typeof auth.token.name === 'string' && auth.token.name.trim().length > 0
        ? auth.token.name.trim()
        : typeof auth.token.email === 'string'
          ? auth.token.email.split('@')[0]
          : 'Family Member',
  };
}

function requireValidCoordinates(lat: unknown, lng: unknown): { lat: number; lng: number } {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !isValidLatitude(lat) || !isValidLongitude(lng)) {
    throw new HttpsError(
      'invalid-argument',
      'We could not read your phone location. Please turn on Location Services and try again.'
    );
  }
  return { lat, lng };
}

function getPepperValue(): string {
  const configured = HOUSE_CODE_PEPPER.value();
  if (configured && configured.length >= 16) {
    return configured;
  }
  // Safe local emulator fallback only; production deploys should always bind HOUSE_CODE_PEPPER.
  return process.env.FUNCTIONS_EMULATOR === 'true'
    ? 'local-emulator-pepper-do-not-use-in-prod'
    : (() => {
        throw new HttpsError('failed-precondition', 'Server secret HOUSE_CODE_PEPPER is not configured.');
      })();
}

interface PooledPhoto {
  url: string;
  sharpness: number;
  takenByName: string;
  isDetail?: boolean;
  preferredHero?: boolean;
}

async function loadMemberHouseDistance(params: {
  houseId: unknown;
  uid: string;
  coords: { lat: number; lng: number };
  invalidIdMessage: string;
  notMemberMessage: string;
  missingSecretMessage?: string;
}): Promise<{
  houseId: string;
  houseRef: FirebaseFirestore.DocumentReference;
  secretRef: FirebaseFirestore.DocumentReference;
  secret: FirebaseFirestore.DocumentData;
  distance: number;
  maxRadiusMeters: number;
}> {
  if (typeof params.houseId !== 'string' || params.houseId.length < 4) {
    throw new HttpsError('invalid-argument', params.invalidIdMessage);
  }
  const houseId = params.houseId;
  const houseRef = db.collection('houses').doc(houseId);
  const memberSnap = await houseRef.collection('members').doc(params.uid).get();
  if (!memberSnap.exists) {
    throw new HttpsError('permission-denied', params.notMemberMessage);
  }

  const secretRef = db.collection('houseSecrets').doc(houseId);
  const secretSnap = await secretRef.get();
  if (!secretSnap.exists) {
    throw new HttpsError(
      'not-found',
      params.missingSecretMessage ?? 'House location record not found.'
    );
  }

  const secret = secretSnap.data()!;
  const distance = haversineDistanceMeters(
    Number(secret.anchorLat),
    Number(secret.anchorLng),
    params.coords.lat,
    params.coords.lng
  );
  const maxRadiusMeters = resolveMaxHouseRadiusMeters(secret.maxRadiusMeters);
  return { houseId, houseRef, secretRef, secret, distance, maxRadiusMeters };
}

const GENERIC_JOIN_DENIED_MSG =
  'That six-digit code did not work at your current location. Please check the six numbers with your family and make sure you are at the house.';

const GENERIC_MERGE_SECOND_DENIED_MSG =
  'That second six-digit code did not work at your current location. Please check both six-digit codes and make sure both houses were started here.';

async function consumeActionRateLimit(
  docId: string,
  uid: string,
  warnTag: string,
  retryMessage: (minutes: number) => string,
  windowMs?: number,
  maxAttempts?: number
): Promise<{ rateRef: FirebaseFirestore.DocumentReference }> {
  const rateRef = db.collection('rateLimits').doc(docId);
  const nowMs = Date.now();

  const result = await db.runTransaction(async (tx) => {
    const rateSnap = await tx.get(rateRef);
    const existingAttempts: number[] = Array.isArray(rateSnap.data()?.attempts)
      ? rateSnap.data()?.attempts
      : [];
    const rateCheck = evaluateRateLimit(existingAttempts, nowMs, windowMs, maxAttempts);
    if (!rateCheck.allowed) {
      return { allowed: false as const, retryAfterSeconds: rateCheck.retryAfterSeconds };
    }
    tx.set(rateRef, {
      attempts: [...rateCheck.prunedAttempts, nowMs],
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { allowed: true as const, retryAfterSeconds: 0 };
  });

  if (!result.allowed) {
    logger.warn(warnTag, {
      uid,
      retryAfterSeconds: result.retryAfterSeconds,
    });
    throw new HttpsError(
      'resource-exhausted',
      retryMessage(Math.ceil(result.retryAfterSeconds / 60))
    );
  }

  return { rateRef };
}

async function recordHouseDistantJoinFailure(houseId: string): Promise<void> {
  const ref = db.collection('rateLimits').doc(`house_join_fail_${houseId}`);
  const nowMs = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const existingAttempts: number[] = Array.isArray(snap.data()?.attempts)
      ? snap.data()?.attempts
      : [];
    const rateCheck = evaluateRateLimit(
      existingAttempts,
      nowMs,
      HOUSE_JOIN_FAIL_WINDOW_MS,
      HOUSE_JOIN_FAIL_MAX_ATTEMPTS
    );
    tx.set(ref, {
      attempts: [...rateCheck.prunedAttempts, nowMs],
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

async function isHouseDistantJoinLocked(houseId: string): Promise<boolean> {
  const ref = db.collection('rateLimits').doc(`house_join_fail_${houseId}`);
  const snap = await ref.get();
  const existingAttempts: number[] = Array.isArray(snap.data()?.attempts)
    ? snap.data()?.attempts
    : [];
  const rateCheck = evaluateRateLimit(
    existingAttempts,
    Date.now(),
    HOUSE_JOIN_FAIL_WINDOW_MS,
    HOUSE_JOIN_FAIL_MAX_ATTEMPTS
  );
  return !rateCheck.allowed;
}

async function findClosestHouseBySixDigitCode(params: {
  code: string;
  pepper: string;
  coords: { lat: number; lng: number };
  excludeHouseId?: string;
}): Promise<{
  houseId: string;
  distance: number;
  secret: FirebaseFirestore.DocumentData;
} | null> {
  const lookupKey = computeCodeLookupKey(params.code, params.pepper);
  const candidatesSnap = await db
    .collection('houseSecrets')
    .where('codeLookupKey', '==', lookupKey)
    .limit(10)
    .get();

  let matchedHouseId: string | null = null;
  let matchedDistance = Number.POSITIVE_INFINITY;
  let matchedSecret: FirebaseFirestore.DocumentData | null = null;

  for (const docSnap of candidatesSnap.docs) {
    if (params.excludeHouseId && docSnap.id === params.excludeHouseId) {
      continue;
    }
    const secret = docSnap.data();
    if (!verifyHouseCode(params.code, String(secret.codeSalt), String(secret.codeHash))) {
      continue;
    }
    const dist = haversineDistanceMeters(
      Number(secret.anchorLat),
      Number(secret.anchorLng),
      params.coords.lat,
      params.coords.lng
    );
    if (dist < matchedDistance) {
      matchedDistance = dist;
      matchedHouseId = docSnap.id;
      matchedSecret = secret;
    }
  }

  if (!matchedHouseId || !matchedSecret) {
    return null;
  }
  return { houseId: matchedHouseId, distance: matchedDistance, secret: matchedSecret };
}

function getDefaultBucket() {
  try {
    const cfg = JSON.parse(process.env.FIREBASE_CONFIG || '{}') as {
      storageBucket?: string;
      projectId?: string;
    };
    const bucketName =
      cfg.storageBucket || (cfg.projectId ? `${cfg.projectId}.firebasestorage.app` : '');
    return bucketName ? getStorage().bucket(bucketName) : getStorage().bucket();
  } catch {
    return getStorage().bucket();
  }
}

async function deleteDroppedStoragePhotos(urls: string[], houseId: string): Promise<void> {
  if (urls.length === 0) return;
  const bucket = getDefaultBucket();
  const allowEmulator = process.env.FUNCTIONS_EMULATOR === 'true';
  const tasks = urls.map(async (url) => {
    const objPath = extractHouseTreasureStoragePath(
      url,
      houseId,
      allowEmulator ? { allowEmulator: true } : undefined
    );
    if (!objPath) return;
    await bucket.file(objPath).delete({ ignoreNotFound: true });
  });
  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === 'rejected') {
      logger.warn('DROP_OLD_PHOTO_FAILED', {
        houseId,
        reason: r.reason instanceof Error ? r.reason.message : String(r.reason),
      });
    }
  }
}

async function commitBatchOpsInChunks(
  ops: Array<(batch: FirebaseFirestore.WriteBatch) => void>,
  chunkSize: number = 400
): Promise<void> {
  for (let i = 0; i < ops.length; i += chunkSize) {
    const batch = db.batch();
    const slice = ops.slice(i, i + chunkSize);
    for (const apply of slice) {
      apply(batch);
    }
    await batch.commit();
  }
}

/**
 * Create a new opaque family house vault anchored to the creator's live GPS.
 * Never stores or indexes street addresses so neighbors cannot search for or peek at houses.
 * Allows multiple family houses per Google account (up to MAX_HOUSES_PER_USER).
 */
export const createHouse = onCall(
  { enforceAppCheck: true, secrets: [HOUSE_CODE_PEPPER], region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { nickname, lat, lng } = request.data ?? {};
    const coords = requireValidCoordinates(lat, lng);

    const existingMembership = await db
      .collection('users')
      .doc(user.uid)
      .collection('houseMemberships')
      .limit(MAX_HOUSES_PER_USER)
      .get();
    if (existingMembership.size >= MAX_HOUSES_PER_USER) {
      throw new HttpsError(
        'resource-exhausted',
        `Your account has reached the limit of ${MAX_HOUSES_PER_USER} family houses.`
      );
    }

    const safeNickname =
      typeof nickname === 'string' ? nickname.trim().slice(0, 60) : '';
    if (safeNickname.length < 2) {
      throw new HttpsError(
        'invalid-argument',
        'Please type a short family name for this house, like Grandma Rose\'s House.'
      );
    }

    const pepper = getPepperValue();
    const houseRef = db.collection('houses').doc();
    const houseId = houseRef.id;
    const sixDigitCode = generateSixDigitCode();
    const secretFields = buildHouseCodeSecretFields(sixDigitCode, pepper);
    const now = FieldValue.serverTimestamp();

    const batch = db.batch();
    batch.set(houseRef, {
      nickname: safeNickname,
      createdByUid: user.uid,
      createdByName: user.displayName,
      createdAt: now,
      updatedAt: now,
      treasureCount: 0,
      memberCount: 1,
    });

    batch.set(houseRef.collection('members').doc(user.uid), {
      uid: user.uid,
      displayName: user.displayName,
      role: 'creator',
      joinedAt: now,
    });

    batch.set(
      db.collection('users').doc(user.uid).collection('houseMemberships').doc(houseId),
      {
        houseId,
        nickname: safeNickname,
        role: 'creator',
        joinedAt: now,
      }
    );

    batch.set(db.collection('houseSecrets').doc(houseId), {
      houseId,
      anchorLat: coords.lat,
      anchorLng: coords.lng,
      maxRadiusMeters: DEFAULT_MAX_HOUSE_RADIUS_METERS,
      ...secretFields,
      createdAt: now,
      updatedAt: now,
    });

    await batch.commit();

    return {
      houseId,
      nickname: safeNickname,
      sixDigitCode,
    };
  }
);

/**
 * Join a family house vault using a 6-digit code AND live GPS within 150 meters.
 * Enforces a strict 5-attempts-per-15-minutes rate limit per Google account
 * and allows multiple family houses per Google account (up to MAX_HOUSES_PER_USER).
 */
export const joinHouse = onCall(
  { enforceAppCheck: true, secrets: [HOUSE_CODE_PEPPER], region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { sixDigitCode: rawCode, lat, lng, accuracyMeters } = request.data ?? {};
    const coords = requireValidCoordinates(lat, lng);
    const code = normalizeSixDigitCode(typeof rawCode === 'string' ? rawCode : '');

    if (!isValidSixDigitCode(code)) {
      throw new HttpsError(
        'invalid-argument',
        'Please enter all six numbers of your family house code.'
      );
    }

    // Idempotently return if the caller is re-entering a code for a house they already belong to
    // while physically at that house (without consuming a rate-limit slot).
    const existingMemberships = await db
      .collection('users')
      .doc(user.uid)
      .collection('houseMemberships')
      .limit(MAX_HOUSES_PER_USER)
      .get();
    if (!existingMemberships.empty) {
      const secretRefs = existingMemberships.docs.map((d) =>
        db.collection('houseSecrets').doc(d.id)
      );
      const secretSnaps = await db.getAll(...secretRefs);
      for (const existingSecretSnap of secretSnaps) {
        if (!existingSecretSnap.exists) continue;
        const existingSecret = existingSecretSnap.data()!;
        const codeMatches = verifyHouseCode(
          code,
          String(existingSecret.codeSalt),
          String(existingSecret.codeHash)
        );
        if (!codeMatches) continue;
        const existingDistance = haversineDistanceMeters(
          Number(existingSecret.anchorLat),
          Number(existingSecret.anchorLng),
          coords.lat,
          coords.lng
        );
        const existingEffectiveRadius = effectiveHouseRadiusMeters(
          accuracyMeters,
          resolveMaxHouseRadiusMeters(existingSecret.maxRadiusMeters)
        );
        if (existingDistance <= existingEffectiveRadius) {
          const existingHouseId = existingSecretSnap.id;
          const existingHouseSnap = await db.collection('houses').doc(existingHouseId).get();
          return {
            houseId: existingHouseId,
            nickname: String(existingHouseSnap.data()?.nickname ?? 'Family House'),
            distanceMeters: Math.round(existingDistance),
          };
        }
      }
      if (existingMemberships.size >= MAX_HOUSES_PER_USER) {
        throw new HttpsError(
          'resource-exhausted',
          `Your account has reached the limit of ${MAX_HOUSES_PER_USER} family houses.`
        );
      }
    }

    const { rateRef } = await consumeActionRateLimit(
      `join_${user.uid}`,
      user.uid,
      'JOIN_RATE_LIMITED',
      (minutes) =>
        `Too many tries. Please wait ${minutes} minutes before trying another house code.`
    );

    const pepper = getPepperValue();
    const matched = await findClosestHouseBySixDigitCode({ code, pepper, coords });

    // Return the exact same generic message for invalid code, too-far, and locked house
    // so guessers can never confirm a valid code or triangulate a house's location.
    if (!matched) {
      logger.warn('JOIN_INVALID_CODE', { uid: user.uid });
      throw new HttpsError('permission-denied', GENERIC_JOIN_DENIED_MSG);
    }

    const matchedHouseId = matched.houseId;
    const matchedDistance = matched.distance;
    const matchedEffectiveRadius = effectiveHouseRadiusMeters(
      accuracyMeters,
      resolveMaxHouseRadiusMeters(matched.secret.maxRadiusMeters)
    );

    if (matchedDistance > matchedEffectiveRadius) {
      logger.warn('JOIN_OUTSIDE_BOUNDARY', {
        uid: user.uid,
        distanceMeters: Math.round(matchedDistance),
      });
      await recordHouseDistantJoinFailure(matchedHouseId);
      throw new HttpsError('permission-denied', GENERIC_JOIN_DENIED_MSG);
    }

    if (await isHouseDistantJoinLocked(matchedHouseId)) {
      logger.warn('JOIN_HOUSE_DISTANT_LOCKED', {
        uid: user.uid,
        houseId: matchedHouseId,
      });
      throw new HttpsError('permission-denied', GENERIC_JOIN_DENIED_MSG);
    }

    const houseRef = db.collection('houses').doc(matchedHouseId);
    const memberRef = houseRef.collection('members').doc(user.uid);
    const houseSnap = await houseRef.get();
    if (!houseSnap.exists) {
      throw new HttpsError('not-found', 'That family house is no longer available.');
    }

    const nickname = String(houseSnap.data()?.nickname ?? 'Family House');
    const now = FieldValue.serverTimestamp();
    const memberSnap = await memberRef.get();

    const batch = db.batch();
    if (!memberSnap.exists) {
      batch.set(memberRef, {
        uid: user.uid,
        displayName: user.displayName,
        role: 'member',
        joinedAt: now,
      });
      batch.update(houseRef, {
        memberCount: FieldValue.increment(1),
        updatedAt: now,
      });
    }

    batch.set(
      db.collection('users').doc(user.uid).collection('houseMemberships').doc(matchedHouseId),
      {
        houseId: matchedHouseId,
        nickname,
        role: memberSnap.exists ? String(memberSnap.data()?.role ?? 'member') : 'member',
        joinedAt: now,
      },
      { merge: true }
    );

    // Clear per-user rate-limit counter after a successful join.
    batch.delete(rateRef);
    await batch.commit();

    return {
      houseId: matchedHouseId,
      nickname,
      distanceMeters: Math.round(matchedDistance),
    };
  }
);

/**
 * Checks that a signed-in member is physically within 150m of the house
 * before starting live scanning. Reading saved stories works from anywhere.
 */
export const verifyScanProximity = onCall(
  { enforceAppCheck: true, region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { houseId, lat, lng, accuracyMeters } = request.data ?? {};
    const coords = requireValidCoordinates(lat, lng);

    const { distance, maxRadiusMeters } = await loadMemberHouseDistance({
      houseId,
      uid: user.uid,
      coords,
      invalidIdMessage: 'Missing family house.',
      notMemberMessage: 'You must join this house with the six-digit family code first.',
    });

    const effectiveRadius = effectiveHouseRadiusMeters(accuracyMeters, maxRadiusMeters);
    const allowed = distance <= effectiveRadius;
    if (!allowed) {
      logger.warn('SCAN_PROXIMITY_BLOCKED', {
        uid: user.uid,
        houseId,
        distanceMeters: Math.round(distance),
      });
    }
    return {
      allowed,
      distanceMeters: Math.round(distance),
      maxRadiusMeters,
    };
  }
);

/**
 * Checks EXIF GPS coordinates from 1..20 selected photos against the house's
 * 150m boundary on the server without ever exposing anchorLat/anchorLng to clients.
 */
export const verifyPhotoLocations = onCall(
  { enforceAppCheck: true, region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { houseId: rawHouseId, photos } = request.data ?? {};
    if (typeof rawHouseId !== 'string' || rawHouseId.trim().length < 4 || rawHouseId.includes('/')) {
      throw new HttpsError('invalid-argument', 'Missing family house.');
    }
    const houseId = rawHouseId.trim();
    if (!Array.isArray(photos) || photos.length === 0 || photos.length > MAX_UPLOAD_PHOTOS) {
      throw new HttpsError(
        'invalid-argument',
        `Please choose between 1 and ${MAX_UPLOAD_PHOTOS} photos at one time.`
      );
    }

    const houseRef = db.collection('houses').doc(houseId);
    const memberSnap = await houseRef.collection('members').doc(user.uid).get();
    if (!memberSnap.exists) {
      throw new HttpsError(
        'permission-denied',
        'You must join this house with the six-digit family code first.'
      );
    }

    const secretSnap = await db.collection('houseSecrets').doc(houseId).get();
    if (!secretSnap.exists) {
      throw new HttpsError('not-found', 'House location record not found.');
    }
    const secret = secretSnap.data()!;
    const anchorLat = Number(secret.anchorLat);
    const anchorLng = Number(secret.anchorLng);
    const maxRadiusMeters = resolveMaxHouseRadiusMeters(secret.maxRadiusMeters);

    const results = photos.map((entry: unknown, idx: number) => {
      const obj = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
      const id =
        typeof obj.id === 'string' && obj.id.trim().length > 0
          ? obj.id.trim().slice(0, 80)
          : `photo_${idx}`;
      const rawLat = obj.lat;
      const rawLng = obj.lng;
      if (rawLat === null || rawLat === undefined || rawLng === null || rawLng === undefined) {
        return {
          id,
          status: 'missing_gps' as const,
          matchesHouse: false,
        };
      }
      if (
        typeof rawLat !== 'number' ||
        typeof rawLng !== 'number' ||
        !isValidLatitude(rawLat) ||
        !isValidLongitude(rawLng)
      ) {
        throw new HttpsError('invalid-argument', 'One of the photo locations could not be read.');
      }
      const distanceMeters = Math.round(
        haversineDistanceMeters(anchorLat, anchorLng, rawLat, rawLng)
      );
      const matchesHouse = distanceMeters <= maxRadiusMeters;
      return {
        id,
        status: matchesHouse ? ('matched' as const) : ('outside_house' as const),
        matchesHouse,
        distanceMeters,
      };
    });

    return {
      maxRadiusMeters,
      allMatched: results.every((r) => r.matchesHouse),
      results,
    };
  }
);

/**
 * Creates a new treasure or merges into an existing one (promoting the sharpest photo)
 * while strictly verifying membership and (for live camera scans) <= 150m live GPS proximity.
 * Pools all captured photos of the item uniformly without separate clue-photo fields.
 */
export const submitOrMergeTreasure = onCall(
  { enforceAppCheck: true, region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { houseId, lat, lng, accuracyMeters, treasure, fromPhotoUpload } = request.data ?? {};
    const isPhotoUpload = fromPhotoUpload === true;
    const photoFilterOpts = isPhotoUpload ? { keepAllUploaded: true } : undefined;

    let houseRef: FirebaseFirestore.DocumentReference;
    if (isPhotoUpload) {
      if (
        typeof houseId !== 'string' ||
        houseId.length < 4 ||
        houseId.includes('/') ||
        !treasure ||
        typeof treasure !== 'object'
      ) {
        throw new HttpsError('invalid-argument', 'Missing hidden history details.');
      }
      houseRef = db.collection('houses').doc(houseId);
      const memberSnap = await houseRef.collection('members').doc(user.uid).get();
      if (!memberSnap.exists) {
        throw new HttpsError(
          'permission-denied',
          'Only family members of this house can save hidden history here.'
        );
      }
      const secretSnap = await db.collection('houseSecrets').doc(houseId).get();
      if (!secretSnap.exists) {
        throw new HttpsError('not-found', 'House location record not found.');
      }
    } else {
      const coords = requireValidCoordinates(lat, lng);

      if (typeof houseId !== 'string' || !treasure || typeof treasure !== 'object') {
        throw new HttpsError('invalid-argument', 'Missing hidden history details.');
      }

      const loaded = await loadMemberHouseDistance({
        houseId,
        uid: user.uid,
        coords,
        invalidIdMessage: 'Missing hidden history details.',
        notMemberMessage: 'Only family members of this house can save hidden history here.',
      });
      houseRef = loaded.houseRef;

      const effectiveRadius = effectiveHouseRadiusMeters(accuracyMeters, loaded.maxRadiusMeters);
      if (loaded.distance > effectiveRadius) {
        logger.warn('SUBMIT_OUTSIDE_BOUNDARY', {
          uid: user.uid,
          houseId,
          distanceMeters: Math.round(loaded.distance),
        });
        throw new HttpsError(
          'permission-denied',
          `You must be inside the family house (within ${Math.round(loaded.maxRadiusMeters)} meters) to add or update hidden history. Reading saved stories still works from home.`
        );
      }
    }

    const authenticityStatus = normalizeAuthenticityStatus(treasure.authenticityStatus);
    const { coolnessScore } = clampScoreBreakdown(
      {
        ageAndAuthenticityScore: treasure.ageAndAuthenticityScore,
        conversationSparkScore: treasure.conversationSparkScore,
        historicalStoryScore: treasure.historicalStoryScore,
      },
      treasure.coolnessScore
    );
    const safeGroundingSources = sanitizeGroundingSources(
      treasure.groundingSources,
      MAX_GROUNDING_SOURCES
    );

    const allowEmulator = process.env.FUNCTIONS_EMULATOR === 'true';
    const expectedBucket = allowEmulator ? undefined : getDefaultBucket().name;
    const assertHousePhotoUrl = (url: string) => {
      if (!extractHouseTreasureStoragePath(url, houseId, { expectedBucket, allowEmulator })) {
        throw new HttpsError(
          'invalid-argument',
          'One of the pictures does not belong to this family house.'
        );
      }
    };

    const incomingPhotos: PooledPhoto[] = [];
    if (Array.isArray(treasure.photos)) {
      for (const item of treasure.photos) {
        if (!item || typeof item !== 'object') continue;
        const url = typeof item.url === 'string' ? item.url.trim() : '';
        if (!url) continue;
        assertHousePhotoUrl(url);
        const sharpness = Math.max(0, Math.min(100, Number(item.sharpness) || 0));
        incomingPhotos.push({
          url,
          sharpness,
          takenByName: user.displayName,
          ...(item.isDetail === true ? { isDetail: true } : {}),
          ...(item.preferredHero === true ? { preferredHero: true } : {}),
        });
      }
    }

    const photoOnly = treasure.photoOnly === true;
    const nowIso = new Date().toISOString();

    const matchedId =
      typeof treasure.matchedExistingTreasureId === 'string' &&
      treasure.matchedExistingTreasureId.trim().length > 0
        ? treasure.matchedExistingTreasureId.trim()
        : null;

    if (matchedId) {
      const existingRef = houseRef.collection('treasures').doc(matchedId);
      const mergedResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(existingRef);
        if (!snap.exists) {
          return {
            skippedDeleted: true as const,
            droppedUrls: incomingPhotos.map((p) => p.url),
          };
        }
        const existing = snap.data()!;
        const existingSharpness = Number(existing.heroPhotoSharpness) || 0;
        const existingHero: PooledPhoto | null =
          typeof existing.heroPhotoUrl === 'string' && existing.heroPhotoUrl
            ? {
                url: existing.heroPhotoUrl,
                sharpness: existingSharpness,
                takenByName: String(existing.discoveredByName ?? 'Family Member'),
                ...(existing.heroPhotoIsDetail === true ? { isDetail: true } : {}),
              }
            : null;
        const existingAdditional: PooledPhoto[] = Array.isArray(existing.additionalPhotos)
          ? existing.additionalPhotos
              .filter((p: unknown) => Boolean(p && typeof p === 'object' && typeof (p as PooledPhoto).url === 'string'))
              .map((p: PooledPhoto) => ({
                url: String(p.url),
                sharpness: Math.max(0, Math.min(100, Number(p.sharpness) || 0)),
                takenByName: String(p.takenByName ?? existing.discoveredByName ?? 'Family Member'),
                ...(p.isDetail === true ? { isDetail: true } : {}),
              }))
          : [];

        const existingUrlSet = new Set<string>([
          ...(existingHero ? [existingHero.url] : []),
          ...existingAdditional.map((p) => p.url),
        ]);

        const {
          hero: bestPhoto,
          additional: keptAdditional,
          droppedIncoming,
          promotedSharpPhoto: shouldPromotePhoto,
        } = mergeTreasurePhotos(existingHero, existingAdditional, incomingPhotos, photoFilterOpts);

        // Only newly incoming blurry/overflow photos can ever be dropped; existing family photos are preserved.
        const droppedUrls = droppedIncoming.map((p) => p.url);

        const contributors: Array<{ uid: string; name: string; contributedAt: string; note: string }> =
          Array.isArray(existing.contributors) ? [...existing.contributors] : [];
        if (!contributors.some((c) => c.uid === user.uid)) {
          contributors.push({
            uid: user.uid,
            name: user.displayName,
            contributedAt: nowIso,
            note: shouldPromotePhoto
              ? 'Added a clearer, less blurry picture'
              : 'Added another picture of this item',
          });
        }

        const existingScore = Number(existing.coolnessScore) || 0;
        const hasNewDetailPhoto = incomingPhotos.some(
          (p) => p.isDetail === true && !existingUrlSet.has(p.url)
        );
        const upgradeStory =
          !photoOnly &&
          coolnessScore > 0 &&
          (coolnessScore >= existingScore ||
            hasNewDetailPhoto ||
            incomingPhotos.length > 1 ||
            existingScore === 0);

        const finalTitle = upgradeStory
          ? (typeof treasure.title === 'string' && treasure.title.trim()
              ? treasure.title.trim().slice(0, 120)
              : String(existing.title ?? 'Family Heirloom'))
          : String(existing.title ?? 'Family Heirloom');
        const finalScore = upgradeStory ? coolnessScore : existingScore;

        const updatedFields: Record<string, unknown> = {
          heroPhotoUrl: bestPhoto?.url ?? String(existing.heroPhotoUrl ?? ''),
          heroPhotoSharpness: bestPhoto?.sharpness ?? existingSharpness,
          heroPhotoIsDetail: bestPhoto?.isDetail === true,
          additionalPhotos: keptAdditional,
          contributors,
          updatedAt: FieldValue.serverTimestamp(),
        };

        if (upgradeStory) {
          updatedFields.title = finalTitle;
          updatedFields.eraGuess =
            typeof treasure.eraGuess === 'string' && treasure.eraGuess.trim()
              ? treasure.eraGuess.trim().slice(0, 80)
              : String(existing.eraGuess ?? 'Date being researched');
          updatedFields.visualSummary =
            typeof treasure.visualSummary === 'string'
              ? treasure.visualSummary.trim().slice(0, 300)
              : String(existing.visualSummary ?? '');
          updatedFields.authenticityStatus = authenticityStatus;
          updatedFields.coolnessScore = finalScore;
          updatedFields.historicalStory = String(
            treasure.historicalStory ?? existing.historicalStory
          ).slice(0, 3000);
          updatedFields.groundingSources = Array.isArray(treasure.groundingSources)
            ? safeGroundingSources
            : sanitizeGroundingSources(existing.groundingSources, 10);
        }

        tx.update(existingRef, updatedFields);
        return {
          skippedDeleted: false as const,
          treasureId: matchedId,
          merged: true,
          promotedSharpPhoto: shouldPromotePhoto,
          droppedUrls,
          title: finalTitle,
          coolnessScore: finalScore,
        };
      });

      if (mergedResult.droppedUrls.length > 0) {
        await deleteDroppedStoragePhotos(mergedResult.droppedUrls, houseId);
      }

      if (mergedResult.skippedDeleted) {
        return {
          treasureId: matchedId,
          merged: false,
          promotedSharpPhoto: false,
          skippedDeleted: true,
          title: '',
          coolnessScore: 0,
        };
      }

      return {
        treasureId: mergedResult.treasureId,
        merged: mergedResult.merged,
        promotedSharpPhoto: mergedResult.promotedSharpPhoto,
        skippedDeleted: false,
        title: mergedResult.title,
        coolnessScore: mergedResult.coolnessScore,
      };
    }

    const pooled = poolAndSortPhotos(incomingPhotos);
    const { kept, dropped } = filterSharpPhotoSet(pooled, photoFilterOpts);
    const bestPhoto = kept[0];
    const keptAdditional = kept.slice(1);
    const droppedNewUrls = dropped.map((p) => p.url);
    const newTitle = String(treasure.title ?? 'Family Heirloom').slice(0, 120);

    const newRef = houseRef.collection('treasures').doc();
    const batch = db.batch();
    batch.set(newRef, {
      id: newRef.id,
      title: newTitle,
      eraGuess: String(treasure.eraGuess ?? 'Date being researched').slice(0, 80),
      visualSummary: String(treasure.visualSummary ?? '').slice(0, 300),
      authenticityStatus,
      coolnessScore,
      heroPhotoUrl: bestPhoto?.url ?? '',
      heroPhotoSharpness: bestPhoto?.sharpness ?? 0,
      heroPhotoIsDetail: bestPhoto?.isDetail === true,
      additionalPhotos: keptAdditional,
      historicalStory: String(treasure.historicalStory ?? '').slice(0, 3000),
      discoveredByUid: user.uid,
      discoveredByName: user.displayName,
      discoveredAtIso: nowIso,
      contributors: [
        {
          uid: user.uid,
          name: user.displayName,
          contributedAt: nowIso,
          note: 'First discovered this hidden history',
        },
      ],
      groundingSources: safeGroundingSources,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.update(houseRef, {
      treasureCount: FieldValue.increment(1),
      updatedAt: FieldValue.serverTimestamp(),
    });
    await batch.commit();

    if (droppedNewUrls.length > 0) {
      await deleteDroppedStoragePhotos(droppedNewUrls, houseId);
    }

    return {
      treasureId: newRef.id,
      merged: false,
      promotedSharpPhoto: true,
      skippedDeleted: false,
      title: newTitle,
      coolnessScore,
    };
  }
);

/**
 * Deletes a saved treasure and all of its Storage photos.
 * Allowed for any verified member of the family house from anywhere (no 150m GPS check required).
 */
export const deleteTreasure = onCall(
  { enforceAppCheck: true, region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { houseId: rawHouseId, treasureId: rawTreasureId } = request.data ?? {};
    const houseId = typeof rawHouseId === 'string' ? rawHouseId.trim() : '';
    const treasureId = typeof rawTreasureId === 'string' ? rawTreasureId.trim() : '';

    if (
      houseId.length < 4 ||
      treasureId.length < 2 ||
      houseId.includes('/') ||
      treasureId.includes('/')
    ) {
      throw new HttpsError('invalid-argument', 'Missing item details.');
    }

    const houseRef = db.collection('houses').doc(houseId);
    const memberSnap = await houseRef.collection('members').doc(user.uid).get();
    if (!memberSnap.exists) {
      throw new HttpsError(
        'permission-denied',
        'Only members of this family house can remove items from the list.'
      );
    }

    const treasureRef = houseRef.collection('treasures').doc(treasureId);
    const txResult = await db.runTransaction(async (tx) => {
      const [treasureSnap, houseSnap] = await Promise.all([
        tx.get(treasureRef),
        tx.get(houseRef),
      ]);
      if (!treasureSnap.exists) {
        return { deleted: false, photoUrls: [] as string[] };
      }

      const data = treasureSnap.data() ?? {};
      const photoUrls: string[] = [];
      if (typeof data.heroPhotoUrl === 'string' && data.heroPhotoUrl.trim().length > 0) {
        photoUrls.push(data.heroPhotoUrl.trim());
      }
      if (Array.isArray(data.additionalPhotos)) {
        for (const item of data.additionalPhotos) {
          if (
            item &&
            typeof item === 'object' &&
            typeof (item as { url?: unknown }).url === 'string' &&
            (item as { url: string }).url.trim().length > 0
          ) {
            photoUrls.push((item as { url: string }).url.trim());
          }
        }
      }

      tx.delete(treasureRef);
      if (houseSnap.exists) {
        const currentCount = Number(houseSnap.data()?.treasureCount) || 0;
        tx.update(houseRef, {
          treasureCount: Math.max(0, currentCount - 1),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      return { deleted: true, photoUrls };
    });

    if (txResult.photoUrls.length > 0) {
      await deleteDroppedStoragePhotos(txResult.photoUrls, houseId);
    }

    return {
      deleted: txResult.deleted,
      treasureId,
    };
  }
);

/**
 * Returns the 6-digit invite code strictly to an existing house member currently
 * within 150 meters of the house.
 */
export const getHouseInviteCode = onCall(
  { enforceAppCheck: true, secrets: [HOUSE_CODE_PEPPER], region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { houseId, lat, lng, accuracyMeters } = request.data ?? {};
    const coords = requireValidCoordinates(lat, lng);

    const { secret, distance, maxRadiusMeters } = await loadMemberHouseDistance({
      houseId,
      uid: user.uid,
      coords,
      invalidIdMessage: 'Missing family house.',
      notMemberMessage: 'Only members of this family house can view the six-digit code.',
    });
    const effectiveRadius = effectiveHouseRadiusMeters(accuracyMeters, maxRadiusMeters);
    if (distance > effectiveRadius) {
      throw new HttpsError(
        'permission-denied',
        `For family privacy, the six-digit house code can only be viewed while you are at the house (within ${Math.round(maxRadiusMeters)} meters).`
      );
    }

    const pepper = getPepperValue();
    const existingCode =
      typeof secret.encryptedCode === 'string'
        ? decryptHouseCode(secret.encryptedCode, pepper)
        : null;
    if (!existingCode) {
      throw new HttpsError(
        'not-found',
        'The six-digit code for this house could not be loaded.'
      );
    }
    return { sixDigitCode: existingCode };
  }
);

/**
 * Combines two separate family houses into one ONLY when the caller proves
 * possession of BOTH 6-digit passcodes while physically within 150 meters of both.
 * Rate-limited to prevent passcode guessing.
 */
export const mergeFamilyHouses = onCall(
  { enforceAppCheck: true, secrets: [HOUSE_CODE_PEPPER], region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { currentHouseId, currentHouseCode, otherHouseCode, lat, lng, accuracyMeters } = request.data ?? {};
    const coords = requireValidCoordinates(lat, lng);

    if (typeof currentHouseId !== 'string' || currentHouseId.length < 4) {
      throw new HttpsError('invalid-argument', 'Missing current family house.');
    }

    const codeA = normalizeSixDigitCode(typeof currentHouseCode === 'string' ? currentHouseCode : '');
    const codeB = normalizeSixDigitCode(typeof otherHouseCode === 'string' ? otherHouseCode : '');
    if (!isValidSixDigitCode(codeA) || !isValidSixDigitCode(codeB)) {
      throw new HttpsError(
        'invalid-argument',
        'Please enter both six-digit house codes to combine two houses.'
      );
    }

    const { rateRef } = await consumeActionRateLimit(
      `merge_${user.uid}`,
      user.uid,
      'MERGE_RATE_LIMITED',
      (minutes) => `Too many tries. Please wait ${minutes} minutes before trying again.`
    );

    const {
      secret: currentSecret,
      distance: currentDistance,
      maxRadiusMeters: currentMaxRadius,
    } = await loadMemberHouseDistance({
      houseId: currentHouseId,
      uid: user.uid,
      coords,
      invalidIdMessage: 'Missing current family house.',
      notMemberMessage: 'You must be a member of your current house to combine it with another.',
      missingSecretMessage: 'Current house location record not found.',
    });
    if (!verifyHouseCode(codeA, String(currentSecret.codeSalt), String(currentSecret.codeHash))) {
      throw new HttpsError(
        'permission-denied',
        'The six-digit code for your current house did not match. Both passcodes are required to combine houses.'
      );
    }

    const currentEffectiveRadius = effectiveHouseRadiusMeters(accuracyMeters, currentMaxRadius);
    if (currentDistance > currentEffectiveRadius) {
      throw new HttpsError(
        'permission-denied',
        `You must be at the house (within ${Math.round(currentMaxRadius)} meters) to combine two houses.`
      );
    }

    const pepper = getPepperValue();
    const otherMatch = await findClosestHouseBySixDigitCode({
      code: codeB,
      pepper,
      coords,
      excludeHouseId: currentHouseId,
    });

    if (!otherMatch) {
      throw new HttpsError('permission-denied', GENERIC_MERGE_SECOND_DENIED_MSG);
    }

    const { houseId: otherHouseId, distance: otherDistance, secret: otherSecret } = otherMatch;
    const otherEffectiveRadius = effectiveHouseRadiusMeters(
      accuracyMeters,
      resolveMaxHouseRadiusMeters(otherSecret.maxRadiusMeters)
    );

    if (otherDistance > otherEffectiveRadius) {
      await recordHouseDistantJoinFailure(otherHouseId);
      throw new HttpsError('permission-denied', GENERIC_MERGE_SECOND_DENIED_MSG);
    }

    if (await isHouseDistantJoinLocked(otherHouseId)) {
      throw new HttpsError('permission-denied', GENERIC_MERGE_SECOND_DENIED_MSG);
    }

    const [
      currentHouseSnap,
      otherHouseSnap,
      currentMembersSnap,
      otherMembersSnap,
      currentTreasuresSnap,
      otherTreasuresSnap,
    ] = await Promise.all([
      db.collection('houses').doc(currentHouseId).get(),
      db.collection('houses').doc(otherHouseId).get(),
      db.collection('houses').doc(currentHouseId).collection('members').get(),
      db.collection('houses').doc(otherHouseId).collection('members').get(),
      db.collection('houses').doc(currentHouseId).collection('treasures').get(),
      db.collection('houses').doc(otherHouseId).collection('treasures').get(),
    ]);

    if (!currentHouseSnap.exists || !otherHouseSnap.exists) {
      throw new HttpsError('not-found', 'One of the two family houses could not be loaded.');
    }

    // Keep whichever house already has more treasures (on tie, keep the other house if current has 0).
    const keepOther =
      otherTreasuresSnap.size > currentTreasuresSnap.size ||
      (otherTreasuresSnap.size === currentTreasuresSnap.size && currentTreasuresSnap.size === 0);

    const targetHouseId = keepOther ? otherHouseId : currentHouseId;
    const sourceHouseId = keepOther ? currentHouseId : otherHouseId;
    const targetHouseData = keepOther ? otherHouseSnap.data()! : currentHouseSnap.data()!;
    const targetMembersSnap = keepOther ? otherMembersSnap : currentMembersSnap;
    const sourceMembersSnap = keepOther ? currentMembersSnap : otherMembersSnap;
    const targetTreasuresSnap = keepOther ? otherTreasuresSnap : currentTreasuresSnap;
    const sourceTreasuresSnap = keepOther ? currentTreasuresSnap : otherTreasuresSnap;

    const targetNickname = String(targetHouseData.nickname ?? 'Family House');
    const targetHouseRef = db.collection('houses').doc(targetHouseId);
    const sourceHouseRef = db.collection('houses').doc(sourceHouseId);
    const targetTreasureIds = new Set(targetTreasuresSnap.docs.map((d) => d.id));
    const targetMemberRoles = new Map<string, string>();
    for (const d of targetMembersSnap.docs) {
      targetMemberRoles.set(d.id, String(d.data().role ?? 'member'));
    }

    const bucket = getDefaultBucket();
    const allowEmulator = process.env.FUNCTIONS_EMULATOR === 'true';
    const expectedBucket = allowEmulator ? undefined : bucket.name;
    const oldPathsToDelete: string[] = [];

    const resolveCopiedDownloadUrl = async (
      destFile: ReturnType<typeof bucket.file>
    ): Promise<string> => {
      try {
        return await getDownloadURL(destFile);
      } catch (err) {
        if (allowEmulator) {
          // firebase-admin v14 getDownloadURL() hits /v0/b/.../o/... without an emulator owner
          // header when STORAGE_EMULATOR_HOST is set, triggering Storage rules 403. Read or mint
          // the download token via GCS metadata API in the emulator only.
          const [meta] = await destFile.getMetadata();
          const rawTokens = meta.metadata?.firebaseStorageDownloadTokens;
          let token =
            typeof rawTokens === 'string' && rawTokens.trim().length > 0
              ? rawTokens.split(',')[0].trim()
              : '';
          if (!token) {
            token = crypto.randomUUID();
            await destFile.setMetadata({
              metadata: {
                ...(meta.metadata ?? {}),
                firebaseStorageDownloadTokens: token,
              },
            });
          }
          const emulatorHost =
            process.env.STORAGE_EMULATOR_HOST ||
            (process.env.FIREBASE_STORAGE_EMULATOR_HOST
              ? `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}`
              : '');
          if (!emulatorHost) throw err;
          return `${emulatorHost}/v0/b/${destFile.bucket.name}/o/${encodeURIComponent(destFile.name)}?alt=media&token=${encodeURIComponent(token)}`;
        }
        await destFile.setMetadata({
          metadata: { firebaseStorageDownloadTokens: crypto.randomUUID() },
        });
        return await getDownloadURL(destFile);
      }
    };

    const relocatePhotoUrl = async (url: string): Promise<string> => {
      const srcPath = extractHouseTreasureStoragePath(url, sourceHouseId, {
        expectedBucket,
        allowEmulator,
      });
      if (!srcPath) return url;
      const destPath = srcPath.replace(
        `houses/${sourceHouseId}/`,
        `houses/${targetHouseId}/`
      );
      const srcFile = bucket.file(srcPath);
      const destFile = bucket.file(destPath);
      await srcFile.copy(destFile);
      try {
        const relocatedUrl = await resolveCopiedDownloadUrl(destFile);
        oldPathsToDelete.push(srcPath);
        return relocatedUrl;
      } catch (err) {
        await destFile.delete({ ignoreNotFound: true }).catch(() => {});
        logger.warn('MERGE_GET_DOWNLOAD_URL_FAILED', {
          sourceHouseId,
          targetHouseId,
          destPath,
          reason: err instanceof Error ? err.message : String(err),
        });
        return url;
      }
    };

    const writeOps: Array<(batch: FirebaseFirestore.WriteBatch) => void> = [];
    const now = FieldValue.serverTimestamp();

    for (const tDoc of sourceTreasuresSnap.docs) {
      const tData = { ...tDoc.data() };
      if (typeof tData.heroPhotoUrl === 'string' && tData.heroPhotoUrl) {
        tData.heroPhotoUrl = await relocatePhotoUrl(tData.heroPhotoUrl);
      }
      if (Array.isArray(tData.additionalPhotos)) {
        const nextAdditional: unknown[] = [];
        for (const item of tData.additionalPhotos) {
          if (item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string') {
            const relocated = await relocatePhotoUrl((item as { url: string }).url);
            nextAdditional.push({ ...(item as Record<string, unknown>), url: relocated });
          } else {
            nextAdditional.push(item);
          }
        }
        tData.additionalPhotos = nextAdditional;
      }

      const newRef = targetTreasureIds.has(tDoc.id)
        ? targetHouseRef.collection('treasures').doc()
        : targetHouseRef.collection('treasures').doc(tDoc.id);
      targetTreasureIds.add(newRef.id);
      tData.id = newRef.id;
      tData.updatedAt = now;

      writeOps.push((batch) => batch.set(newRef, tData));
      writeOps.push((batch) => batch.delete(tDoc.ref));
    }

    for (const mDoc of sourceMembersSnap.docs) {
      const uid = mDoc.id;
      const mData = mDoc.data();
      const existingRole = targetMemberRoles.get(uid);
      if (!existingRole) {
        targetMemberRoles.set(uid, 'member');
        writeOps.push((batch) =>
          batch.set(targetHouseRef.collection('members').doc(uid), {
            uid,
            displayName: String(mData.displayName ?? 'Family Member'),
            role: 'member',
            joinedAt: mData.joinedAt ?? now,
          })
        );
      }
      writeOps.push((batch) =>
        batch.set(
          db.collection('users').doc(uid).collection('houseMemberships').doc(targetHouseId),
          {
            houseId: targetHouseId,
            nickname: targetNickname,
            role: existingRole ?? 'member',
            joinedAt: mData.joinedAt ?? now,
          },
          { merge: true }
        )
      );
      writeOps.push((batch) =>
        batch.delete(db.collection('users').doc(uid).collection('houseMemberships').doc(sourceHouseId))
      );
      writeOps.push((batch) => batch.delete(mDoc.ref));
    }

    const totalTreasures = targetTreasuresSnap.size + sourceTreasuresSnap.size;
    const totalMembers = targetMemberRoles.size;
    writeOps.push((batch) =>
      batch.update(targetHouseRef, {
        treasureCount: totalTreasures,
        memberCount: totalMembers,
        updatedAt: now,
      })
    );
    writeOps.push((batch) => batch.delete(sourceHouseRef));
    writeOps.push((batch) => batch.delete(db.collection('houseSecrets').doc(sourceHouseId)));
    writeOps.push((batch) => batch.delete(rateRef));

    await commitBatchOpsInChunks(writeOps, 400);

    // Best-effort cleanup of copied old Storage objects after Firestore commit succeeds.
    if (oldPathsToDelete.length > 0) {
      await Promise.allSettled(
        oldPathsToDelete.map((p) => bucket.file(p).delete({ ignoreNotFound: true }))
      );
    }

    const targetSixDigitCode = keepOther ? codeB : codeA;

    const callerRole = targetMemberRoles.get(user.uid) === 'creator' ? 'creator' : 'member';
    return {
      houseId: targetHouseId,
      nickname: targetNickname,
      role: callerRole,
      sixDigitCode: targetSixDigitCode,
      movedTreasures: sourceTreasuresSnap.size,
    };
  }
);

/**
 * Receives deduplicated, rate-capped diagnostic error and warning batches from phone browsers.
 * enforceAppCheck is intentionally false so App Check / startup errors still reach Cloud Logging.
 * Writes nothing to Firestore.
 */
export const reportClientDiagnostic = onCall(
  { enforceAppCheck: false, region: 'us-central1' },
  async (request) => {
    const data = request.data ?? {};
    const events = Array.isArray(data.events) ? data.events.slice(0, 10) : [];
    const env = data.env && typeof data.env === 'object' ? data.env : {};
    const safe = (val: unknown, max: number) =>
      typeof val === 'string' ? val.slice(0, max) : '';

    const sharedMeta = {
      uid: request.auth?.uid ?? 'anonymous',
      ua: safe(env.ua, 240),
      screen: safe(env.screen, 40),
      online: typeof env.online === 'boolean' ? env.online : undefined,
    };

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const level = ev.level === 'warn' ? 'warn' : 'error';
      const payload = {
        ...sharedMeta,
        context: safe(ev.context, 100),
        clientMessage: safe(ev.message, 500),
        code: safe(ev.code, 80),
        repeatCount:
          typeof ev.repeatCount === 'number' && Number.isFinite(ev.repeatCount)
            ? Math.max(0, Math.min(10_000, Math.round(ev.repeatCount)))
            : undefined,
        extra:
          ev.extra && typeof ev.extra === 'object'
            ? JSON.stringify(ev.extra).slice(0, 800)
            : undefined,
        clientTime: safe(ev.clientTime, 60),
      };
      if (level === 'warn') {
        logger.warn('CLIENT_WARN', payload);
      } else {
        logger.error('CLIENT_ERROR', payload);
      }
    }

    return { logged: true, count: events.length };
  }
);

/**
 * Reserves one daily Stage 3 history-lookup slot for a family house.
 * Enforces DAILY_HOUSE_RESEARCH_LIMIT (30 lookups/house/UTC day) atomically.
 */
export const reserveResearchQuota = onCall(
  { enforceAppCheck: true, region: 'us-central1' },
  async (request) => {
    const user = requireSignedIn(request.auth);
    const { houseId: rawHouseId } = request.data ?? {};
    const houseId = typeof rawHouseId === 'string' ? rawHouseId.trim() : '';
    if (houseId.length < 4 || houseId.includes('/')) {
      throw new HttpsError('invalid-argument', 'Missing family house.');
    }

    const memberSnap = await db
      .collection('houses')
      .doc(houseId)
      .collection('members')
      .doc(user.uid)
      .get();
    if (!memberSnap.exists) {
      throw new HttpsError(
        'permission-denied',
        'Only members of this family house can look up items here.'
      );
    }

    const dayKey = new Date().toISOString().slice(0, 10);
    const quotaRef = db.collection('rateLimits').doc(`research_quota_${houseId}_${dayKey}`);
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(quotaRef);
      const current = Number(snap.data()?.count) || 0;
      if (current >= DAILY_HOUSE_RESEARCH_LIMIT) {
        return { allowed: false as const, usedToday: current };
      }
      const next = current + 1;
      tx.set(quotaRef, {
        houseId,
        dayKey,
        count: next,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { allowed: true as const, usedToday: next };
    });

    if (!outcome.allowed) {
      logger.warn('HOUSE_RESEARCH_QUOTA_EXCEEDED', {
        uid: user.uid,
        houseId,
        dayKey,
        limit: DAILY_HOUSE_RESEARCH_LIMIT,
      });
      throw new HttpsError(
        'resource-exhausted',
        `Your family has reached today's limit of ${DAILY_HOUSE_RESEARCH_LIMIT} history lookups for this house. You can keep reading all saved stories, and look up more items tomorrow.`
      );
    }

    return {
      allowed: true,
      usedToday: outcome.usedToday,
      limit: DAILY_HOUSE_RESEARCH_LIMIT,
    };
  }
);


