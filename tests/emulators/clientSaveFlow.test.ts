import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteApp } from 'firebase/app';
import { CustomProvider, initializeAppCheck } from 'firebase/app-check';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
} from 'firebase/auth';
import { connectFirestoreEmulator } from 'firebase/firestore';
import { connectFunctionsEmulator } from 'firebase/functions';
import { connectStorageEmulator } from 'firebase/storage';
import { BackgroundResearchQueue } from '../../src/services/backgroundResearch';
import { getLiveFirebaseServices } from '../../src/services/firebase';
import {
  createFamilyHouse,
  fetchHouseInviteCode,
  getUserHouse,
  getUserHouses,
  removeHouseTreasure,
  reserveHouseResearchQuota,
  resolveStartingHouse,
  subscribeToHouseTreasures,
} from '../../src/services/houseService';
import type {
  HistorianResearchResult,
  HouseMembership,
  TreasureRecord,
  UserProfile,
} from '../../src/types/treasure';

const PROJECT_ID = 'demo-heirloom-test';
const HOME_COORDS = { lat: 37.7749, lng: -122.4194 };

const EMULATOR_APP_CHECK_JWT = [
  Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
  Buffer.from(
    JSON.stringify({ sub: '1:000000000000:web:emulator', aud: [`projects/${PROJECT_ID}`] })
  ).toString('base64url'),
  'emulator',
].join('.');

function makeJpegDataUrl(variantByte: number): string {
  const bytes = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
    0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, variantByte & 0xff, 0xff, 0xd9,
  ]);
  return `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}`;
}

function makeResearchResult(params: {
  title: string;
  age: number;
  spark: number;
  story: number;
  eraGuess: string;
  visualSummary: string;
  historicalStory: string;
  bestHeroPhotoIndex?: number;
}): HistorianResearchResult {
  const coolnessScore = params.age + params.spark + params.story;
  return {
    title: params.title,
    eraGuess: params.eraGuess,
    visualSummary: params.visualSummary,
    authenticityStatus: 'Likely Authentic Original',
    ageAndAuthenticityScore: params.age,
    conversationSparkScore: params.spark,
    historicalStoryScore: params.story,
    coolnessScore,
    historicalStory: params.historicalStory,
    groundingSources: [{ title: 'Family Archive', url: 'https://example.org/archive' }],
    ...(params.bestHeroPhotoIndex !== undefined
      ? { bestHeroPhotoIndex: params.bestHeroPhotoIndex }
      : {}),
  };
}

describe('Real client-to-emulator save & live re-ranking flow', () => {
  let user: UserProfile;
  let house: HouseMembership;
  let unsubscribe: (() => void) | null = null;
  let latestSnapshot: TreasureRecord[] = [];
  const snapshotWaiters: Array<{
    predicate: (items: TreasureRecord[]) => boolean;
    resolve: (items: TreasureRecord[]) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  let appToDelete: ReturnType<typeof getLiveFirebaseServices> extends infer T
    ? T extends { app: infer A }
      ? A | null
      : null
    : null = null;

  function notifySnapshot(items: TreasureRecord[]) {
    latestSnapshot = items;
    for (let i = snapshotWaiters.length - 1; i >= 0; i--) {
      const waiter = snapshotWaiters[i];
      if (waiter.predicate(items)) {
        clearTimeout(waiter.timer);
        snapshotWaiters.splice(i, 1);
        waiter.resolve(items);
      }
    }
  }

  function waitForSnapshot(
    predicate: (items: TreasureRecord[]) => boolean,
    label: string,
    timeoutMs = 15_000
  ): Promise<TreasureRecord[]> {
    if (predicate(latestSnapshot)) {
      return Promise.resolve(latestSnapshot);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = snapshotWaiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) snapshotWaiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for snapshot (${label}). Last snapshot: ${JSON.stringify(
              latestSnapshot.map((i) => ({
                id: i.id,
                title: i.title,
                coolnessScore: i.coolnessScore,
                houseRank: i.houseRank,
                additionalPhotos: i.additionalPhotos.length,
              }))
            )}`
          )
        );
      }, timeoutMs);
      snapshotWaiters.push({ predicate, resolve, reject, timer });
    });
  }

  beforeAll(async () => {
    const services = getLiveFirebaseServices();
    expect(services).not.toBeNull();
    appToDelete = services!.app;

    connectAuthEmulator(services!.auth, 'http://127.0.0.1:9099', {
      disableWarnings: true,
    });
    connectFirestoreEmulator(services!.db, '127.0.0.1', 8080);
    connectStorageEmulator(services!.storage, '127.0.0.1', 9199);
    connectFunctionsEmulator(services!.functions, '127.0.0.1', 5001);

    initializeAppCheck(services!.app, {
      provider: new CustomProvider({
        getToken: async () => ({
          token: EMULATOR_APP_CHECK_JWT,
          expireTimeMillis: Date.now() + 3_600_000,
        }),
      }),
      isTokenAutoRefreshEnabled: false,
    });

    const email = `e2e-client-${Date.now()}@example.test`;
    const cred = await createUserWithEmailAndPassword(
      services!.auth,
      email,
      'password-1234'
    );
    user = {
      uid: cred.user.uid,
      displayName: 'Grandkid E2E',
      email,
    };

    house = await createFamilyHouse('E2E Heirloom House', HOME_COORDS);
    const loadedHouse = await getUserHouse(user);
    expect(loadedHouse?.houseId).toBe(house.houseId);

    const inviteCode = await fetchHouseInviteCode(house.houseId, HOME_COORDS);
    expect(inviteCode).toBe(house.sixDigitCode);

    unsubscribe = subscribeToHouseTreasures(house.houseId, notifySnapshot);
  }, 30_000);

  afterAll(async () => {
    unsubscribe?.();
    for (const waiter of snapshotWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Test suite finished.'));
    }
    if (appToDelete) {
      await deleteApp(appToDelete);
    }
  });

  it('uploads photos, saves via BackgroundResearchQueue, merges detail shots without re-uploading, and live re-ranks #1/#2/#3', async () => {
    const compassPhoto1 = makeJpegDataUrl(1);
    const clockPhoto = makeJpegDataUrl(2);
    const trainPhoto = makeJpegDataUrl(3);
    const compassStampPhoto = makeJpegDataUrl(4);

    const savedEvents: Array<{ jobId: string; id: string; title: string; merged: boolean }> = [];
    const jobErrors: unknown[] = [];

    const queue = new BackgroundResearchQueue({
      maxConcurrency: 1,
      checkQuotaFn: reserveHouseResearchQuota,
      getCoordsFn: async () => HOME_COORDS,
      researchFn: async ({ photoDataUrls, workingTitle }) => {
        if (workingTitle === 'Brass Compass') {
          if (photoDataUrls.length >= 2) {
            return makeResearchResult({
              title: 'Brass Compass',
              age: 43,
              spark: 33,
              story: 19,
              eraGuess: '1880s',
              visualSummary: 'Pocket compass with maker stamp',
              historicalStory: 'Upgraded after reading the engraved maker stamp.',
              bestHeroPhotoIndex: 0,
            });
          }
          return makeResearchResult({
            title: 'Brass Compass',
            age: 28,
            spark: 22,
            story: 12,
            eraGuess: 'Early 1900s',
            visualSummary: 'Aged brass pocket compass',
            historicalStory: 'Initial story before checking the underside.',
          });
        }
        if (workingTitle === '1890s Mantle Clock') {
          return makeResearchResult({
            title: '1890s Mantle Clock',
            age: 40,
            spark: 30,
            story: 18,
            eraGuess: '1890s',
            visualSummary: 'Carved wooden mantle clock',
            historicalStory: 'A Victorian parlor centerpiece.',
          });
        }
        return makeResearchResult({
          title: 'Tin Toy Train',
          age: 34,
          spark: 26,
          story: 14,
          eraGuess: '1930s',
          visualSummary: 'Painted tin locomotive',
          historicalStory: 'Classic pre-war lithographed toy train.',
        });
      },
      onTreasureSaved: ({ jobId, completedFind }) => {
        savedEvents.push({
          jobId,
          id: completedFind.id,
          title: completedFind.title,
          merged: completedFind.merged,
        });
      },
      onJobError: ({ error }) => {
        jobErrors.push(error);
      },
    });

    // 1. Save Brass Compass (score 62)
    const compassJobId = queue.enqueue({
      user,
      house,
      workingTitle: 'Brass Compass',
      visualSummary: 'Aged brass pocket compass',
      preliminarySummary: 'Brass compass on shelf',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: compassPhoto1, sharpness: 78, isDetail: false },
    });

    const snap1 = await waitForSnapshot(
      (items) => items.length === 1 && items[0].title === 'Brass Compass',
      'first item saved'
    );
    expect(jobErrors).toEqual([]);
    const compassInitial = snap1[0];
    expect(compassInitial.houseRank).toBe(1);
    expect(compassInitial.coolnessScore).toBe(62);
    const compassInitialHeroUrl = compassInitial.heroPhotoUrl;
    const compassFetch = await fetch(compassInitialHeroUrl);
    expect(compassFetch.status).toBe(200);

    // 2. Save 1890s Mantle Clock (score 88) and Tin Toy Train (score 74)
    queue.enqueue({
      user,
      house,
      workingTitle: '1890s Mantle Clock',
      visualSummary: 'Carved wooden mantle clock',
      preliminarySummary: 'Mantle clock on fireplace',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: clockPhoto, sharpness: 82, isDetail: false },
    });
    queue.enqueue({
      user,
      house,
      workingTitle: 'Tin Toy Train',
      visualSummary: 'Painted tin locomotive',
      preliminarySummary: 'Tin toy train on sideboard',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: trainPhoto, sharpness: 80, isDetail: false },
    });

    const snap3 = await waitForSnapshot(
      (items) => items.length === 3,
      'three items saved'
    );
    expect(jobErrors).toEqual([]);
    expect(snap3.map((i) => [i.houseRank, i.title, i.coolnessScore])).toEqual([
      [1, '1890s Mantle Clock', 88],
      [2, 'Tin Toy Train', 74],
      [3, 'Brass Compass', 62],
    ]);

    // 3. Attach close-up detail shot to Brass Compass -> merges & upgrades to score 95 (#1)
    const attached = queue.attachCloseUpPhoto(compassJobId, {
      dataUrl: compassStampPhoto,
      sharpness: 40,
      isDetail: true,
    });
    expect(attached).toBe(true);

    const snapUpgraded = await waitForSnapshot(
      (items) =>
        items.length === 3 &&
        items.some((i) => i.title === 'Brass Compass' && i.coolnessScore === 95),
      'compass upgraded to 95'
    );
    expect(jobErrors).toEqual([]);
    expect(snapUpgraded).toHaveLength(3);
    expect(snapUpgraded.map((i) => [i.houseRank, i.title, i.coolnessScore])).toEqual([
      [1, 'Brass Compass', 95],
      [2, '1890s Mantle Clock', 88],
      [3, 'Tin Toy Train', 74],
    ]);

    const compassUpgraded = snapUpgraded[0];
    expect(compassUpgraded.id).toBe(compassInitial.id);
    expect(compassUpgraded.heroPhotoUrl).toBe(compassInitialHeroUrl);
    expect(compassUpgraded.additionalPhotos).toHaveLength(1);
    expect(compassUpgraded.additionalPhotos[0].isDetail).toBe(true);
    // onSnapshot fires on Firestore commit before the callable HTTP response triggers onTreasureSaved.
    const deadline = Date.now() + 5_000;
    while (!savedEvents.some((e) => e.jobId === compassJobId && e.merged)) {
      if (Date.now() > deadline) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(savedEvents.some((e) => e.jobId === compassJobId && e.merged)).toBe(true);

    // 4. Remove Brass Compass -> Clock re-ranks back to #1 and Train to #2
    await removeHouseTreasure({
      houseId: house.houseId,
      treasureId: compassUpgraded.id,
    });

    const snapAfterDelete = await waitForSnapshot(
      (items) => items.length === 2,
      'after deleting compass'
    );
    expect(snapAfterDelete.map((i) => [i.houseRank, i.title, i.coolnessScore])).toEqual([
      [1, '1890s Mantle Clock', 88],
      [2, 'Tin Toy Train', 74],
    ]);
  }, 45_000);

  it('supports multiple grandparents houses on one account, auto-selects the house you are standing in via GPS, and detects when at home outside all houses', async () => {
    const OTHER_COORDS = { lat: 37.82, lng: -122.27 };
    const AWAY_COORDS = { lat: 37.5, lng: -122.0 };

    const grandpaHouse = await createFamilyHouse("Grandpa Joe's House", OTHER_COORDS);
    const twoHouses = await getUserHouses(user);
    expect(twoHouses).toHaveLength(2);
    expect(twoHouses.some((h) => h.houseId === house.houseId)).toBe(true);
    expect(twoHouses.some((h) => h.houseId === grandpaHouse.houseId)).toBe(true);

    const atFirstHouse = await resolveStartingHouse(twoHouses, {
      getCoords: async () => HOME_COORDS,
    });
    expect(atFirstHouse?.house.houseId).toBe(house.houseId);
    expect(atFirstHouse?.matchedByGps).toBe(true);
    expect(atFirstHouse?.allOutside).toBe(false);

    const atGrandpaHouse = await resolveStartingHouse(twoHouses, {
      getCoords: async () => OTHER_COORDS,
    });
    expect(atGrandpaHouse?.house.houseId).toBe(grandpaHouse.houseId);
    expect(atGrandpaHouse?.house.nickname).toBe("Grandpa Joe's House");
    expect(atGrandpaHouse?.matchedByGps).toBe(true);
    expect(atGrandpaHouse?.allOutside).toBe(false);

    const awayFromBoth = await resolveStartingHouse(twoHouses, {
      getCoords: async () => AWAY_COORDS,
    });
    expect(awayFromBoth?.matchedByGps).toBe(false);
    expect(awayFromBoth?.allOutside).toBe(true);
  }, 30_000);
});
