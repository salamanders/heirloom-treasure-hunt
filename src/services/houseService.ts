import {
  onAuthStateChanged,
  signInWithPopup,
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
  HistoryItem,
  UserProfile,
} from '../types/history';
import { getLiveFirebaseServices } from './firebase';
import { rankHouseItems } from './historyMerge';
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

export function subscribeToAuth(
  onUser: (user: UserProfile | null) => void
): () => void {
  const services = getLiveFirebaseServices();
  if (!services) {
    onUser(null);
    return () => {};
  }
  return onAuthStateChanged(services.auth, (fbUser) => {
    onUser(fbUser ? toUserProfile(fbUser) : null);
  });
}

export async function signInWithGoogle(): Promise<UserProfile> {
  const services = requireFirebaseServices(
    'Firebase is not connected yet. Add your Firebase project keys in .env.local to sign in.'
  );
  const result = await signInWithPopup(services.auth, services.googleProvider);
  return toUserProfile(result.user);
}

function extractJoinedAtIso(rawJoinedAt: unknown): string {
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

export async function getUserHouses(user: UserProfile): Promise<HouseMembership[]> {
  const services = getLiveFirebaseServices();
  if (!services) {
    return [];
  }
  const q = query(
    collection(services.db, 'users', user.uid, 'houseMemberships'),
    limit(20)
  );
  const snap = await getDocs(q);
  const items: HouseMembership[] = snap.docs.map((d) => {
    const data = d.data();
    return {
      houseId: String(data.houseId ?? d.id),
      nickname: String(data.nickname ?? 'Family House'),
      role: data.role === 'creator' ? 'creator' : 'member',
      joinedAtIso: extractJoinedAtIso(data.joinedAt),
    };
  });
  return items.sort((a, b) => {
    const byDate = b.joinedAtIso.localeCompare(a.joinedAtIso);
    return byDate !== 0 ? byDate : a.nickname.localeCompare(b.nickname);
  });
}

export async function getUserHouse(user: UserProfile): Promise<HouseMembership | null> {
  const list = await getUserHouses(user);
  return list[0] ?? null;
}

const SCANNER_SHORTCUT_MAX_ITEMS = 5;

/**
 * Checks whether a house has fewer than 5 saved items so launch can
 * shortcut straight to the scanner while the house is still getting started.
 */
export async function houseHasFewItems(
  houseId: string,
  threshold: number = SCANNER_SHORTCUT_MAX_ITEMS
): Promise<boolean> {
  const services = getLiveFirebaseServices();
  if (!services) return false;
  try {
    const snap = await getDocs(
      query(collection(services.db, 'houses', houseId, 'items'), limit(threshold))
    );
    return snap.size < threshold;
  } catch (err) {
    logClientWarn(
      'houseHasFewItems',
      err instanceof Error ? err.message : String(err),
      { houseId }
    );
    return false;
  }
}

/**
 * Picks whichever joined family house the user is physically standing inside (within 150m).
 * Checks GPS even for a single house so away-from-house launches open straight to History List
 * without flashing the camera; GPS denial/timeout also falls back to History List.
 */
export async function resolveStartingHouse(
  houses: HouseMembership[],
  deps?: {
    getCoords?: () => Promise<Coordinates>;
    checkProximity?: (
      house: { houseId: string },
      coords: Coordinates
    ) => Promise<{ allowed: boolean; distanceMeters: number; maxRadiusMeters?: number }>;
  }
): Promise<{
  house: HouseMembership;
  matchedByGps: boolean;
  allOutside: boolean;
} | null> {
  if (houses.length === 0) return null;
  const getCoords = deps?.getCoords ?? requestBrowserCoordinates;
  const checkProx = deps?.checkProximity ?? checkScanProximity;
  try {
    const coords = await getCoords();
    const checks = await Promise.allSettled(
      houses.map(async (house) => ({
        house,
        result: await checkProx({ houseId: house.houseId }, coords),
      }))
    );
    const fulfilled = checks
      .filter(
        (
          c
        ): c is PromiseFulfilledResult<{
          house: HouseMembership;
          result: { allowed: boolean; distanceMeters: number; maxRadiusMeters?: number };
        }> => c.status === 'fulfilled'
      )
      .map((c) => c.value);
    const allowedMatches = fulfilled
      .filter((entry) => entry.result.allowed)
      .sort((a, b) => a.result.distanceMeters - b.result.distanceMeters);
    if (allowedMatches.length > 0) {
      return {
        house: allowedMatches[0].house,
        matchedByGps: true,
        allOutside: false,
      };
    }
    const allConfirmedOutside =
      fulfilled.length === houses.length &&
      fulfilled.every((entry) => !entry.result.allowed);
    return {
      house: houses[0],
      matchedByGps: false,
      allOutside: allConfirmedOutside || fulfilled.length === 0,
    };
  } catch {
    return { house: houses[0], matchedByGps: false, allOutside: true };
  }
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
      movedItems: number;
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
 * Reserves one daily history-lookup slot for the family house (30 lookups per day).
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
export function subscribeToHouseItems(
  houseId: string,
  onUpdate: (items: HistoryItem[]) => void
): () => void {
  const services = getLiveFirebaseServices();
  if (!services) {
    onUpdate([]);
    return () => {};
  }

  const q = query(
    collection(services.db, 'houses', houseId, 'items'),
    orderBy('historyScore', 'desc')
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
      } as HistoryItem;
    });
    onUpdate(rankHouseItems(items));
  });
}

export interface SaveItemResult {
  itemId: string;
  title: string;
  historyScore: number;
  merged: boolean;
  skippedDeleted: boolean;
  uploadedUrlByDataUrl: Record<string, string>;
}

export async function saveOrMergeHouseItem(params: {
  user: UserProfile;
  house: HouseMembership;
  coords: Coordinates | null;
  matchedExistingItemId: string | null;
  research: HistorianResearchResult;
  photos: Array<{
    dataUrl: string;
    uploadedUrl?: string;
    sharpness: number;
    isDetail?: boolean;
    preferredHero?: boolean;
  }>;
  photoOnly?: boolean;
  fromPhotoUpload?: boolean;
  aiCurated?: boolean;
  replaceExistingHero?: boolean;
}): Promise<SaveItemResult> {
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
        ...(photo.preferredHero ? { preferredHero: true } : {}),
      };
    }
    if (!photo.dataUrl) return null;
    const storageRef = ref(
      services.storage,
      `houses/${params.house.houseId}/items/${params.user.uid}/${photoId}_${idx}.jpg`
    );
    await uploadString(storageRef, photo.dataUrl, 'data_url');
    newlyUploadedRefs.push(storageRef);
    const url = await getDownloadURL(storageRef);
    uploadedUrlByDataUrl[photo.dataUrl] = url;
    return {
      url,
      sharpness: photo.sharpness,
      ...(photo.isDetail ? { isDetail: true } : {}),
      ...(photo.preferredHero ? { preferredHero: true } : {}),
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
    .filter(
      (p): p is { url: string; sharpness: number; isDetail?: boolean; preferredHero?: boolean } =>
        p !== null
    );

  let serverResult: {
    itemId: string;
    merged: boolean;
    promotedSharpPhoto: boolean;
    skippedDeleted?: boolean;
    title?: string;
    historyScore?: number;
  };
  try {
    serverResult = await callCloudFunction<
      Record<string, unknown>,
      {
        itemId: string;
        merged: boolean;
        promotedSharpPhoto: boolean;
        skippedDeleted?: boolean;
        title?: string;
        historyScore?: number;
      }
    >('submitOrMergeItem', {
      houseId: params.house.houseId,
      ...(params.fromPhotoUpload ? { fromPhotoUpload: true } : {}),
      ...(params.coords
        ? {
            lat: params.coords.lat,
            lng: params.coords.lng,
            ...(params.coords.accuracyMeters !== undefined
              ? { accuracyMeters: params.coords.accuracyMeters }
              : {}),
          }
        : {}),
      item: {
        matchedExistingItemId: params.matchedExistingItemId,
        ...(params.photoOnly ? { photoOnly: true } : {}),
        ...(params.aiCurated ? { aiCurated: true } : {}),
        ...(params.replaceExistingHero ? { replaceExistingHero: true } : {}),
        title: params.research.title,
        eraGuess: params.research.eraGuess,
        visualSummary: params.research.visualSummary,
        authenticityStatus: params.research.authenticityStatus,
        historyScore: params.research.historyScore,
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
    itemId: serverResult.itemId,
    title: serverResult.title || params.research.title || 'Family Heirloom',
    historyScore:
      typeof serverResult.historyScore === 'number'
        ? serverResult.historyScore
        : params.research.historyScore,
    merged: serverResult.merged,
    skippedDeleted: serverResult.skippedDeleted === true,
    uploadedUrlByDataUrl,
  };
}

/**
 * Permanently removes a saved item and its Storage photos.
 * Any verified member of the family house can call this from anywhere.
 */
export async function removeHouseItem(params: {
  houseId: string;
  itemId: string;
}): Promise<void> {
  await callCloudFunction<
    { houseId: string; itemId: string },
    { deleted: boolean; itemId: string }
  >('deleteItem', {
    houseId: params.houseId,
    itemId: params.itemId,
  });
}
