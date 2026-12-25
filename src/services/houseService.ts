import {
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
} from 'firebase/auth';
import {
  collection,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import {
  deleteObject,
  getDownloadURL,
  ref,
  uploadString,
  type StorageReference,
} from 'firebase/storage';
import type {
  Coordinates,
  HistorianResearchResult,
  HouseMembership,
  TreasureRecord,
  UserProfile,
} from '../types/treasure';
import { getLiveFirebaseServices } from './firebase';
import { rankHouseTreasures } from './treasureMerge';
import { logClientError, logClientWarn } from './clientLogger';

function createCodedGeoError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export function requestBrowserCoordinates(): Promise<Coordinates> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      const err = createCodedGeoError(
        'geo/unavailable-api',
        'Your phone browser cannot share location. Please try Safari on iPhone or Chrome on Android.'
      );
      logClientError('geolocation_unavailable', err);
      reject(err);
      return;
    }

    const fail = (err: GeolocationPositionError) => {
      logClientError('geolocation_failed', err, { code: err.code, message: err.message });
      const coded =
        err.code === 1
          ? createCodedGeoError(
              'geo/permission-denied',
              'We need your phone location to make sure you are inside the family house. Please allow Location access and try again.'
            )
          : err.code === 3
            ? createCodedGeoError(
                'geo/timeout',
                'Getting your location took too long. Moving closer to a window can help indoors.'
              )
            : createCodedGeoError(
                'geo/position-unavailable',
                'We could not read your phone location right now. Moving closer to a window can help indoors.'
              );
      reject(coded);
    };

    const succeed = (pos: GeolocationPosition) => {
      resolve({
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        ...(Number.isFinite(pos.coords.accuracy)
          ? { accuracyMeters: Math.round(pos.coords.accuracy) }
          : {}),
      });
    };

    navigator.geolocation.getCurrentPosition(
      succeed,
      (err) => {
        // code 1 = PERMISSION_DENIED (do not retry); code 2/3 = UNAVAILABLE/TIMEOUT indoors -> fallback.
        if (err.code !== 1) {
          logClientWarn(
            'geolocation_high_accuracy_fallback',
            'High-accuracy GPS timed out or unavailable; retrying coarse location',
            { code: err.code, message: err.message }
          );
          navigator.geolocation.getCurrentPosition(succeed, fail, {
            enableHighAccuracy: false,
            timeout: 10000,
            maximumAge: 60000,
          });
          return;
        }
        fail(err);
      },
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 30000 }
    );
  });
}

function requireFirebaseServices(message: string = 'Firebase is not connected yet.') {
  const services = getLiveFirebaseServices();
  if (!services) {
    throw new Error(message);
  }
  return services;
}

async function callCloudFunction<TReq, TRes>(name: string, data: TReq): Promise<TRes> {
  const services = requireFirebaseServices();
  const fn = httpsCallable<TReq, TRes>(services.functions, name);
  const res = await fn(data);
  return res.data;
}

function toUserProfile(fbUser: {
  uid: string;
  displayName: string | null;
  email: string | null;
}): UserProfile {
  return {
    uid: fbUser.uid,
    displayName: fbUser.displayName || fbUser.email?.split('@')[0] || 'Family Member',
    email: fbUser.email || '',
  };
}

const AUTH_REDIRECT_PENDING_KEY = 'heirloom_auth_redirect_ts';
const AUTH_REDIRECT_TTL_MS = 5 * 60 * 1000;

/**
 * Use same-tab `signInWithRedirect` on iOS, iPadOS (including desktop-UA iPad Safari),
 * and mobile browsers whenever `authDomain` matches the current page hostname so no
 * popup tab opens or auto-closes into an older Safari tab.
 */
export function shouldPreferRedirectSignIn(params: {
  currentHostname: string;
  authDomain: string;
  userAgent: string;
  maxTouchPoints?: number;
}): boolean {
  const host = params.currentHostname.trim().toLowerCase();
  const authHost = params.authDomain.trim().toLowerCase();
  if (!host || !authHost || host !== authHost) {
    return false;
  }

  const ua = params.userAgent || '';
  const isMobileUa = /(iPhone|iPad|iPod|Android|Mobile)/i.test(ua);
  const isIPadDesktopMode = /Macintosh/i.test(ua) && (params.maxTouchPoints ?? 0) > 1;
  return isMobileUa || isIPadDesktopMode;
}

export function markPendingAuthRedirect(nowMs: number = Date.now()): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(AUTH_REDIRECT_PENDING_KEY, String(nowMs));
    }
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}

export function hasPendingAuthRedirect(nowMs: number = Date.now()): boolean {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) {
      return false;
    }
    const raw = window.sessionStorage.getItem(AUTH_REDIRECT_PENDING_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    if (!Number.isFinite(ts) || nowMs - ts > AUTH_REDIRECT_TTL_MS) {
      window.sessionStorage.removeItem(AUTH_REDIRECT_PENDING_KEY);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function clearPendingAuthRedirect(): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(AUTH_REDIRECT_PENDING_KEY);
    }
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}

export function subscribeToAuth(
  onUser: (user: UserProfile | null) => void
): () => void {
  const services = getLiveFirebaseServices();
  if (!services) {
    onUser(null);
    return () => {};
  }
  return onAuthStateChanged(services.auth, (fbUser) => {
    if (fbUser) {
      clearPendingAuthRedirect();
    }
    onUser(fbUser ? toUserProfile(fbUser) : null);
  });
}

export async function completePendingGoogleRedirect(): Promise<UserProfile | null> {
  const services = getLiveFirebaseServices();
  if (!services) {
    clearPendingAuthRedirect();
    return null;
  }
  try {
    const result = await getRedirectResult(services.auth);
    return result?.user ? toUserProfile(result.user) : null;
  } finally {
    clearPendingAuthRedirect();
  }
}

/**
 * Initiates Google Sign-In. Returns the signed-in UserProfile for desktop popup login,
 * or `null` when navigating in the same tab via `signInWithRedirect` on mobile browsers.
 */
export async function signInWithGoogle(): Promise<UserProfile | null> {
  const services = requireFirebaseServices(
    'Firebase is not connected yet. Add your Firebase project keys in .env.local to sign in.'
  );
  const currentHostname = typeof window !== 'undefined' ? window.location.hostname : '';
  const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0;

  if (
    shouldPreferRedirectSignIn({
      currentHostname,
      authDomain: services.authDomain,
      userAgent,
      maxTouchPoints,
    })
  ) {
    markPendingAuthRedirect();
    await signInWithRedirect(services.auth, services.googleProvider);
    return null;
  }

  try {
    const result = await signInWithPopup(services.auth, services.googleProvider);
    return toUserProfile(result.user);
  } catch (err) {
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    const isSameOriginAuth =
      currentHostname.trim().toLowerCase() === services.authDomain.trim().toLowerCase();
    if (
      isSameOriginAuth &&
      (code === 'auth/popup-blocked' ||
        code === 'auth/operation-not-supported-in-this-environment')
    ) {
      markPendingAuthRedirect();
      await signInWithRedirect(services.auth, services.googleProvider);
      return null;
    }
    throw err;
  }
}

export function extractJoinedAtIso(rawJoinedAt: unknown): string {
  if (typeof rawJoinedAt === 'string' && rawJoinedAt.trim().length > 0) {
    return rawJoinedAt.trim();
  }
  if (rawJoinedAt && typeof rawJoinedAt === 'object') {
    const maybeToDate = (rawJoinedAt as { toDate?: unknown }).toDate;
    if (typeof maybeToDate === 'function') {
      const date = (maybeToDate as () => Date).call(rawJoinedAt);
      if (date instanceof Date && !Number.isNaN(date.getTime())) {
        return date.toISOString();
      }
    }
    const seconds = (rawJoinedAt as { seconds?: unknown }).seconds;
    if (typeof seconds === 'number' && Number.isFinite(seconds)) {
      return new Date(seconds * 1000).toISOString();
    }
  }
  return '';
}

export async function getUserHouse(user: UserProfile): Promise<HouseMembership | null> {
  const services = getLiveFirebaseServices();
  if (!services) {
    return null;
  }
  const q = query(
    collection(services.db, 'users', user.uid, 'houseMemberships'),
    limit(1)
  );
  const snap = await getDocs(q);
  if (snap.empty) {
    return null;
  }
  const d = snap.docs[0];
  const data = d.data();
  return {
    houseId: String(data.houseId ?? d.id),
    nickname: String(data.nickname ?? 'Family House'),
    role: data.role === 'creator' ? 'creator' : 'member',
    joinedAtIso: extractJoinedAtIso(data.joinedAt),
  };
}

export async function createFamilyHouse(
  nickname: string,
  coords: Coordinates
): Promise<HouseMembership> {
  const data = await callCloudFunction<
    { nickname: string; lat: number; lng: number },
    { houseId: string; nickname: string; sixDigitCode: string }
  >('createHouse', { nickname, lat: coords.lat, lng: coords.lng });
  return {
    houseId: data.houseId,
    nickname: data.nickname,
    role: 'creator',
    sixDigitCode: data.sixDigitCode,
    joinedAtIso: new Date().toISOString(),
  };
}

export async function joinFamilyHouse(
  sixDigitCode: string,
  coords: Coordinates
): Promise<HouseMembership> {
  const data = await callCloudFunction<
    { sixDigitCode: string; lat: number; lng: number; accuracyMeters?: number },
    { houseId: string; nickname: string; distanceMeters: number }
  >('joinHouse', {
    sixDigitCode,
    lat: coords.lat,
    lng: coords.lng,
    ...(coords.accuracyMeters !== undefined ? { accuracyMeters: coords.accuracyMeters } : {}),
  });
  return {
    houseId: data.houseId,
    nickname: data.nickname,
    role: 'member',
    joinedAtIso: new Date().toISOString(),
  };
}

/**
 * Checks whether the current user is within 150 meters of the house to allow scanning/saving.
 * Reading saved stories is always allowed even after driving home.
 */
export async function checkScanProximity(
  house: { houseId: string },
  coords: Coordinates
): Promise<{ allowed: boolean; distanceMeters: number; maxRadiusMeters?: number }> {
  return callCloudFunction<
    { houseId: string; lat: number; lng: number; accuracyMeters?: number },
    { allowed: boolean; distanceMeters: number; maxRadiusMeters?: number }
  >('verifyScanProximity', {
    houseId: house.houseId,
    lat: coords.lat,
    lng: coords.lng,
    ...(coords.accuracyMeters !== undefined ? { accuracyMeters: coords.accuracyMeters } : {}),
  });
}

/**
 * Fetches the 6-digit invite code from the server while standing within 150 meters
 * of the house so the code works even after reloading the browser.
 */
export async function fetchHouseInviteCode(
  houseId: string,
  coords: Coordinates
): Promise<string> {
  const data = await callCloudFunction<
    { houseId: string; lat: number; lng: number; accuracyMeters?: number },
    { sixDigitCode: string }
  >('getHouseInviteCode', {
    houseId,
    lat: coords.lat,
    lng: coords.lng,
    ...(coords.accuracyMeters !== undefined ? { accuracyMeters: coords.accuracyMeters } : {}),
  });
  return data.sixDigitCode;
}

/**
 * Combines two houses into one ONLY when the caller provides both 6-digit passcodes
 * while standing within 150 meters of both houses.
 */
export async function mergeTwoFamilyHouses(params: {
  currentHouseId: string;
  currentHouseCode: string;
  otherHouseCode: string;
  coords: Coordinates;
}): Promise<HouseMembership> {
  const data = await callCloudFunction<
    {
      currentHouseId: string;
      currentHouseCode: string;
      otherHouseCode: string;
      lat: number;
      lng: number;
      accuracyMeters?: number;
    },
    {
      houseId: string;
      nickname: string;
      role: 'creator' | 'member';
      sixDigitCode: string;
      movedTreasures: number;
    }
  >('mergeFamilyHouses', {
    currentHouseId: params.currentHouseId,
    currentHouseCode: params.currentHouseCode,
    otherHouseCode: params.otherHouseCode,
    lat: params.coords.lat,
    lng: params.coords.lng,
    ...(params.coords.accuracyMeters !== undefined
      ? { accuracyMeters: params.coords.accuracyMeters }
      : {}),
  });
  return {
    houseId: data.houseId,
    nickname: data.nickname,
    role: data.role === 'creator' ? 'creator' : 'member',
    sixDigitCode: data.sixDigitCode,
    joinedAtIso: new Date().toISOString(),
  };
}

/**
 * Reserves one daily history-lookup slot for the family house (150 lookups per day).
 * Photo-only saves do not call this.
 */
export async function reserveHouseResearchQuota(houseId: string): Promise<void> {
  await callCloudFunction<
    { houseId: string },
    { allowed: boolean; usedToday: number; limit: number }
  >('reserveResearchQuota', { houseId });
}

/**
 * Subscribes to real-time collaborative leaderboard updates for a family house.
 */
export function subscribeToHouseTreasures(
  houseId: string,
  onUpdate: (treasures: TreasureRecord[]) => void
): () => void {
  const services = getLiveFirebaseServices();
  if (!services) {
    onUpdate([]);
    return () => {};
  }

  const q = query(
    collection(services.db, 'houses', houseId, 'treasures'),
    orderBy('coolnessScore', 'desc')
  );
  return onSnapshot(q, (snap) => {
    const items = snap.docs.map((d) => {
      const data = d.data();
      return {
        ...data,
        id: d.id,
        additionalPhotos: Array.isArray(data.additionalPhotos) ? data.additionalPhotos : [],
        contributors: Array.isArray(data.contributors) ? data.contributors : [],
        groundingSources: Array.isArray(data.groundingSources) ? data.groundingSources : [],
      } as TreasureRecord;
    });
    onUpdate(rankHouseTreasures(items));
  });
}

export interface SaveTreasureResult {
  treasureId: string;
  title: string;
  coolnessScore: number;
  merged: boolean;
  skippedDeleted: boolean;
  uploadedUrlByDataUrl: Record<string, string>;
}

export async function saveOrMergeHouseTreasure(params: {
  user: UserProfile;
  house: HouseMembership;
  coords: Coordinates;
  matchedExistingTreasureId: string | null;
  research: HistorianResearchResult;
  photos: Array<{ dataUrl: string; uploadedUrl?: string; sharpness: number; isDetail?: boolean }>;
  photoOnly?: boolean;
}): Promise<SaveTreasureResult> {
  const services = requireFirebaseServices();

  const photoId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const newlyUploadedRefs: StorageReference[] = [];
  const uploadedUrlByDataUrl: Record<string, string> = {};

  const cleanupOrphans = async () => {
    if (newlyUploadedRefs.length === 0) return;
    await Promise.allSettled(newlyUploadedRefs.map((r) => deleteObject(r)));
  };

  const uploadTasks = params.photos.map(async (photo, idx) => {
    if (photo.uploadedUrl) {
      if (photo.dataUrl) {
        uploadedUrlByDataUrl[photo.dataUrl] = photo.uploadedUrl;
      }
      return {
        url: photo.uploadedUrl,
        sharpness: photo.sharpness,
        ...(photo.isDetail ? { isDetail: true } : {}),
      };
    }
    if (!photo.dataUrl) return null;
    const storageRef = ref(
      services.storage,
      `houses/${params.house.houseId}/treasures/${params.user.uid}/${photoId}_${idx}.jpg`
    );
    await uploadString(storageRef, photo.dataUrl, 'data_url');
    newlyUploadedRefs.push(storageRef);
    const url = await getDownloadURL(storageRef);
    uploadedUrlByDataUrl[photo.dataUrl] = url;
    return {
      url,
      sharpness: photo.sharpness,
      ...(photo.isDetail ? { isDetail: true } : {}),
    };
  });

  const settled = await Promise.allSettled(uploadTasks);
  const firstRejection = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (firstRejection) {
    await cleanupOrphans();
    throw firstRejection.reason;
  }

  const uploadedPhotos = settled
    .map((r) => (r.status === 'fulfilled' ? r.value : null))
    .filter((p): p is { url: string; sharpness: number; isDetail?: boolean } => p !== null);

  let serverResult: {
    treasureId: string;
    merged: boolean;
    promotedSharpPhoto: boolean;
    skippedDeleted?: boolean;
    title?: string;
    coolnessScore?: number;
  };
  try {
    serverResult = await callCloudFunction<
      Record<string, unknown>,
      {
        treasureId: string;
        merged: boolean;
        promotedSharpPhoto: boolean;
        skippedDeleted?: boolean;
        title?: string;
        coolnessScore?: number;
      }
    >('submitOrMergeTreasure', {
      houseId: params.house.houseId,
      lat: params.coords.lat,
      lng: params.coords.lng,
      ...(params.coords.accuracyMeters !== undefined
        ? { accuracyMeters: params.coords.accuracyMeters }
        : {}),
      treasure: {
        matchedExistingTreasureId: params.matchedExistingTreasureId,
        ...(params.photoOnly ? { photoOnly: true } : {}),
        title: params.research.title,
        eraGuess: params.research.eraGuess,
        visualSummary: params.research.visualSummary,
        authenticityStatus: params.research.authenticityStatus,
        coolnessScore: params.research.coolnessScore,
        ageAndAuthenticityScore: params.research.ageAndAuthenticityScore,
        conversationSparkScore: params.research.conversationSparkScore,
        historicalStoryScore: params.research.historicalStoryScore,
        photos: uploadedPhotos,
        historicalStory: params.research.historicalStory,
        groundingSources: params.research.groundingSources,
      },
    });
  } catch (err) {
    await cleanupOrphans();
    throw err;
  }

  return {
    treasureId: serverResult.treasureId,
    title: serverResult.title || params.research.title || 'Family Heirloom',
    coolnessScore:
      typeof serverResult.coolnessScore === 'number'
        ? serverResult.coolnessScore
        : params.research.coolnessScore,
    merged: serverResult.merged,
    skippedDeleted: serverResult.skippedDeleted === true,
    uploadedUrlByDataUrl,
  };
}

/**
 * Permanently removes a saved treasure and its Storage photos.
 * Any verified member of the family house can call this from anywhere.
 */
export async function removeHouseTreasure(params: {
  houseId: string;
  treasureId: string;
}): Promise<void> {
  await callCloudFunction<
    { houseId: string; treasureId: string },
    { deleted: boolean; treasureId: string }
  >('deleteTreasure', {
    houseId: params.houseId,
    treasureId: params.treasureId,
  });
}
