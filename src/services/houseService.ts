import {
  signInWithPopup,
  onAuthStateChanged,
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
import { getDownloadURL, ref, uploadString } from 'firebase/storage';
import type {
  Coordinates,
  HistorianResearchResult,
  HouseMembership,
  TreasureRecord,
  UserProfile,
} from '../types/treasure';
import { getLiveFirebaseServices } from './firebase';
import { mergeOrInsertTreasure, rankHouseTreasures } from './treasureMerge';
import { logClientError, logClientWarn } from './clientLogger';

export function requestBrowserCoordinates(): Promise<Coordinates> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      const err = new Error(
        'Your phone browser cannot share location. Please try Safari on iPhone or Chrome on Android.'
      );
      logClientError('geolocation_unavailable', err);
      reject(err);
      return;
    }

    const fail = (err: GeolocationPositionError) => {
      logClientError('geolocation_failed', err, { code: err.code, message: err.message });
      reject(
        new Error(
          'We need your phone location to make sure you are inside the family house. Please allow Location access and try again.'
        )
      );
    };

    const succeed = (pos: GeolocationPosition) => {
      resolve({
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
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
            maximumAge: 30000,
          });
          return;
        }
        fail(err);
      },
      { enableHighAccuracy: true, timeout: 6000, maximumAge: 15000 }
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
    joinedAtIso: new Date().toISOString(),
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
    { sixDigitCode: string; lat: number; lng: number },
    { houseId: string; nickname: string; distanceMeters: number }
  >('joinHouse', { sixDigitCode, lat: coords.lat, lng: coords.lng });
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
): Promise<{ allowed: boolean; distanceMeters: number }> {
  return callCloudFunction<
    { houseId: string; lat: number; lng: number },
    { allowed: boolean; distanceMeters: number }
  >('verifyScanProximity', { houseId: house.houseId, lat: coords.lat, lng: coords.lng });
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
    { houseId: string; lat: number; lng: number },
    { sixDigitCode: string }
  >('getHouseInviteCode', { houseId, lat: coords.lat, lng: coords.lng });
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

export async function saveOrMergeHouseTreasure(params: {
  user: UserProfile;
  house: HouseMembership;
  coords: Coordinates;
  existingTreasures: TreasureRecord[];
  matchedExistingTreasureId: string | null;
  research: HistorianResearchResult;
  photos: Array<{ dataUrl: string; sharpness: number; isDetail?: boolean }>;
}): Promise<{ savedTreasure: TreasureRecord; updatedList: TreasureRecord[]; merged: boolean }> {
  const services = requireFirebaseServices();

  const photoId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const uploadedPhotos: Array<{ url: string; sharpness: number; isDetail?: boolean }> = [];

  for (let idx = 0; idx < params.photos.length; idx++) {
    const photo = params.photos[idx];
    if (!photo.dataUrl) continue;
    const storageRef = ref(
      services.storage,
      `houses/${params.house.houseId}/treasures/${photoId}_${idx}.jpg`
    );
    await uploadString(storageRef, photo.dataUrl, 'data_url');
    const url = await getDownloadURL(storageRef);
    uploadedPhotos.push({
      url,
      sharpness: photo.sharpness,
      ...(photo.isDetail ? { isDetail: true } : {}),
    });
  }

  await callCloudFunction('submitOrMergeTreasure', {
    houseId: params.house.houseId,
    lat: params.coords.lat,
    lng: params.coords.lng,
    treasure: {
      matchedExistingTreasureId: params.matchedExistingTreasureId,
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

  // Optimistic local merge until live Firestore onSnapshot fires.
  const outcome = mergeOrInsertTreasure({
    existingList: params.existingTreasures,
    matchedExistingTreasureId: params.matchedExistingTreasureId,
    research: params.research,
    photos: uploadedPhotos,
    finder: params.user,
  });
  return {
    savedTreasure: outcome.savedTreasure,
    updatedList: outcome.treasures,
    merged: outcome.merged,
  };
}
