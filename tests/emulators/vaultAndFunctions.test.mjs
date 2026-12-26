import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, describe, test } from 'node:test';
import { initializeApp as initClientApp, deleteApp as deleteClientApp } from 'firebase/app';
import { CustomProvider, initializeAppCheck } from 'firebase/app-check';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
} from 'firebase/auth';
import {
  collection,
  connectFirestoreEmulator,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  setDoc,
} from 'firebase/firestore';
import {
  connectFunctionsEmulator,
  getFunctions,
  httpsCallable,
} from 'firebase/functions';
import {
  connectStorageEmulator,
  deleteObject,
  getDownloadURL,
  getStorage,
  ref as storageRef,
  uploadBytes,
} from 'firebase/storage';

const PROJECT_ID = 'demo-heirloom-test';
const STORAGE_BUCKET = `${PROJECT_ID}.appspot.com`;

process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.FIREBASE_AUTH_EMULATOR_HOST ??= '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST ??= '127.0.0.1:8080';
process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= '127.0.0.1:9199';

const requireFromFunctions = createRequire(
  new URL('../../functions/package.json', import.meta.url)
);
const { initializeApp: initAdminApp, deleteApp: deleteAdminApp } = requireFromFunctions('firebase-admin/app');
const { getFirestore: getAdminFirestore } = requireFromFunctions('firebase-admin/firestore');
const { getStorage: getAdminStorage } = requireFromFunctions('firebase-admin/storage');

const adminApp = initAdminApp({
  projectId: PROJECT_ID,
  storageBucket: STORAGE_BUCKET,
});
const adminDb = getAdminFirestore(adminApp);
const adminBucket = getAdminStorage(adminApp).bucket(STORAGE_BUCKET);

const HOME_LAT = 37.7749;
const HOME_LNG = -122.4194;
const ONE_METER_LAT = 1 / 111_320;
const latOffsetMeters = (meters) => HOME_LAT + meters * ONE_METER_LAT;

const TINY_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

const GENERIC_JOIN_DENIED_MSG =
  'That six-digit code did not work at your current location. Please check the six numbers with your family and make sure you are at the house.';

const clientApps = [];
let userCounter = 0;

const EMULATOR_APP_CHECK_JWT = [
  Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url'),
  Buffer.from(
    JSON.stringify({ sub: '1:000000000000:web:emulator', aud: [`projects/${PROJECT_ID}`] })
  ).toString('base64url'),
  'emulator',
].join('.');

async function createSignedInClient(label, { withAppCheck = true } = {}) {
  userCounter += 1;
  const app = initClientApp(
    {
      apiKey: 'demo-api-key',
      authDomain: `${PROJECT_ID}.firebaseapp.com`,
      projectId: PROJECT_ID,
      storageBucket: STORAGE_BUCKET,
      appId: '1:000000000000:web:emulator',
    },
    `client-${label}-${userCounter}`
  );
  clientApps.push(app);

  if (withAppCheck) {
    initializeAppCheck(app, {
      provider: new CustomProvider({
        getToken: async () => ({
          token: EMULATOR_APP_CHECK_JWT,
          expireTimeMillis: Date.now() + 3_600_000,
        }),
      }),
      isTokenAutoRefreshEnabled: false,
    });
  }

  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });

  const db = getFirestore(app);
  connectFirestoreEmulator(db, '127.0.0.1', 8080);

  const storage = getStorage(app);
  connectStorageEmulator(storage, '127.0.0.1', 9199);

  const functions = getFunctions(app, 'us-central1');
  connectFunctionsEmulator(functions, '127.0.0.1', 5001);

  const email = `${label}-${userCounter}@example.test`;
  const cred = await createUserWithEmailAndPassword(auth, email, 'password-1234');

  return {
    app,
    auth,
    db,
    storage,
    functions,
    uid: cred.user.uid,
    call: (name, data) => httpsCallable(functions, name)(data),
  };
}

async function uploadTreasurePhoto(client, houseId, fileName, bytes = TINY_JPEG) {
  const path = `houses/${houseId}/treasures/${client.uid}/${fileName}`;
  const ref = storageRef(client.storage, path);
  await uploadBytes(ref, bytes, { contentType: 'image/jpeg' });
  const url = await getDownloadURL(ref);
  return { path, ref, url };
}

function getErrorCode(err) {
  return typeof err?.code === 'string' ? err.code : '';
}

function getErrorMessage(err) {
  return typeof err?.message === 'string'
    ? err.message.replace(/\s*\[\d{3}\]$/, '').trim()
    : '';
}

async function expectCallableError(promise, expectedCode) {
  try {
    await promise;
    assert.fail(`Expected callable to reject with ${expectedCode}, but it succeeded.`);
  } catch (err) {
    assert.equal(
      getErrorCode(err),
      expectedCode,
      `Expected ${expectedCode}, got ${getErrorCode(err)} (${getErrorMessage(err)})`
    );
    return err;
  }
}

async function expectRuleDenied(promise, label) {
  try {
    await promise;
    assert.fail(`Expected rule denial for ${label}, but operation succeeded.`);
  } catch (err) {
    const code = getErrorCode(err);
    assert.match(
      code,
      /(permission-denied|unauthorized)/i,
      `Expected permission denial for ${label}, got ${code}: ${getErrorMessage(err)}`
    );
  }
}

describe('Hidden History emulator integration tests', () => {
  let owner;
  let member;
  let outsider;
  let houseId;
  let sixDigitCode;

  before(async () => {
    owner = await createSignedInClient('owner');
    member = await createSignedInClient('member');
    outsider = await createSignedInClient('outsider');

    const res = await owner.call('createHouse', {
      nickname: 'Grandma Test House',
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    houseId = res.data.houseId;
    sixDigitCode = res.data.sixDigitCode;
    assert.ok(houseId);
    assert.match(sixDigitCode, /^\d{6}$/);

    const joined = await member.call('joinHouse', {
      sixDigitCode,
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    assert.equal(joined.data.houseId, houseId);
  });

  after(async () => {
    await Promise.allSettled(clientApps.map((app) => deleteClientApp(app)));
    await deleteAdminApp(adminApp);
  });

  test('1. joinHouse rejects missing App Check and parallel race enforces <= 5 permission-denied per user', async () => {
    const noAppCheckClient = await createSignedInClient('no-app-check', { withAppCheck: false });
    await expectCallableError(
      noAppCheckClient.call('joinHouse', {
        sixDigitCode: '000000',
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/unauthenticated'
    );

    const racer = await createSignedInClient('racer');
    const badCode = sixDigitCode === '000000' ? '111111' : '000000';

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        racer.call('joinHouse', {
          sixDigitCode: badCode,
          lat: HOME_LAT,
          lng: HOME_LNG,
        })
      )
    );

    const deniedCount = results.filter(
      (r) => r.status === 'rejected' && getErrorCode(r.reason) === 'functions/permission-denied'
    ).length;
    const rateLimitedCount = results.filter(
      (r) => r.status === 'rejected' && getErrorCode(r.reason) === 'functions/resource-exhausted'
    ).length;

    assert.ok(deniedCount >= 1 && deniedCount <= 5, `Expected 1..5 denied, got ${deniedCount}`);
    assert.equal(
      deniedCount + rateLimitedCount,
      10,
      `Expected all 10 calls to be denied or rate-limited, got denied=${deniedCount}, limited=${rateLimitedCount}`
    );
    assert.ok(rateLimitedCount >= 5, `Expected >=5 rate-limited, got ${rateLimitedCount}`);
  });

  test('2. joinHouse returns unified oracle-free errors, blocks member probing, and locks distant brute force', async () => {
    const badCode = sixDigitCode === '000001' ? '222222' : '000001';

    const wrongCodeErr = await expectCallableError(
      outsider.call('joinHouse', {
        sixDigitCode: badCode,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );
    const farCodeErr = await expectCallableError(
      outsider.call('joinHouse', {
        sixDigitCode,
        lat: latOffsetMeters(500),
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );

    assert.equal(wrongCodeErr.message, farCodeErr.message);
    assert.equal(getErrorMessage(wrongCodeErr), GENERIC_JOIN_DENIED_MSG);
    assert.equal(getErrorMessage(farCodeErr), GENERIC_JOIN_DENIED_MSG);
    assert.doesNotMatch(getErrorMessage(farCodeErr), /\b\d{2,4}\s*m\b|meter/i);

    // Already-connected member probing another house gets already-exists without leaking code validity.
    const otherOwner = await createSignedInClient('other-owner');
    const otherHouse = await otherOwner.call('createHouse', {
      nickname: 'Other Family House',
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    const probeValidErr = await expectCallableError(
      member.call('joinHouse', {
        sixDigitCode: otherHouse.data.sixDigitCode,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/already-exists'
    );
    const probeInvalidErr = await expectCallableError(
      member.call('joinHouse', {
        sixDigitCode: otherHouse.data.sixDigitCode === '999998' ? '888887' : '999998',
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/already-exists'
    );
    assert.equal(getErrorMessage(probeValidErr), getErrorMessage(probeInvalidErr));

    // 20 distant failures lock the house for joining with the exact same generic permission-denied error.
    for (let u = 0; u < 4; u += 1) {
      const attacker = await createSignedInClient(`distant-${u}`);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const err = await expectCallableError(
          attacker.call('joinHouse', {
            sixDigitCode: otherHouse.data.sixDigitCode,
            lat: latOffsetMeters(500),
            lng: HOME_LNG,
          }),
          'functions/permission-denied'
        );
        assert.equal(getErrorMessage(err), GENERIC_JOIN_DENIED_MSG);
      }
    }

    const lateFamilyMember = await createSignedInClient('late-family');
    const lockedErr = await expectCallableError(
      lateFamilyMember.call('joinHouse', {
        sixDigitCode: otherHouse.data.sixDigitCode,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );
    assert.equal(getErrorMessage(lockedErr), GENERIC_JOIN_DENIED_MSG);
  });

  test('3. GPS accuracy tolerance caps bonus radius at +50m', async () => {
    const withinBonus = await member.call('verifyScanProximity', {
      houseId,
      lat: latOffsetMeters(175),
      lng: HOME_LNG,
      accuracyMeters: 40,
    });
    assert.equal(withinBonus.data.allowed, true);

    const beyondCap = await member.call('verifyScanProximity', {
      houseId,
      lat: latOffsetMeters(220),
      lng: HOME_LNG,
      accuracyMeters: 500,
    });
    assert.equal(beyondCap.data.allowed, false);

    const joinerWithinBonus = await createSignedInClient('gps-ok');
    const joinOk = await joinerWithinBonus.call('joinHouse', {
      sixDigitCode,
      lat: latOffsetMeters(175),
      lng: HOME_LNG,
      accuracyMeters: 40,
    });
    assert.equal(joinOk.data.houseId, houseId);

    const joinerBeyondCap = await createSignedInClient('gps-far');
    const joinFail = await expectCallableError(
      joinerBeyondCap.call('joinHouse', {
        sixDigitCode,
        lat: latOffsetMeters(220),
        lng: HOME_LNG,
        accuracyMeters: 500,
      }),
      'functions/permission-denied'
    );
    assert.equal(getErrorMessage(joinFail), GENERIC_JOIN_DENIED_MSG);
  });

  test('4. submitOrMergeTreasure validates URLs, sanitizes sources, keeps old photos, supports photoOnly, and skips deleted targets', async () => {
    // Reject cross-house and external URLs.
    await expectCallableError(
      member.call('submitOrMergeTreasure', {
        houseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
        treasure: {
          title: 'Bad External Photo',
          photos: [{ url: 'https://evil.example/pic.jpg', sharpness: 80 }],
          ageAndAuthenticityScore: 30,
          conversationSparkScore: 20,
          historicalStoryScore: 10,
        },
      }),
      'functions/invalid-argument'
    );

    await expectCallableError(
      member.call('submitOrMergeTreasure', {
        houseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
        treasure: {
          title: 'Cross House Photo',
          photos: [
            {
              url: `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/${encodeURIComponent(`houses/other-house/treasures/${member.uid}/stolen.jpg`)}?alt=media`,
              sharpness: 80,
            },
          ],
          ageAndAuthenticityScore: 30,
          conversationSparkScore: 20,
          historicalStoryScore: 10,
        },
      }),
      'functions/invalid-argument'
    );

    // Create initial item with one valid photo and mixed grounding sources.
    const photo1 = await uploadTreasurePhoto(owner, houseId, 'vase-1.jpg');
    const created = await owner.call('submitOrMergeTreasure', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      treasure: {
        title: 'Blue Ceramic Vase',
        eraGuess: '1930s',
        visualSummary: 'Glazed cobalt vase',
        historicalStory: 'Initial family story.',
        authenticityStatus: 'Likely Period Piece',
        ageAndAuthenticityScore: 20,
        conversationSparkScore: 20,
        historicalStoryScore: 10,
        photos: [{ url: photo1.url, sharpness: 60 }],
        groundingSources: [
          { title: 'Good Source', url: 'https://example.org/vase' },
          { title: 'Bad JS Link', url: 'javascript:alert(1)' },
          { title: 'Bad HTTP Link', url: 'http://example.org/insecure' },
        ],
      },
    });
    const treasureId = created.data.treasureId;
    assert.equal(created.data.merged, false);
    assert.equal(created.data.skippedDeleted, false);

    const afterCreate = (await getDoc(doc(owner.db, 'houses', houseId, 'treasures', treasureId))).data();
    assert.equal(afterCreate.coolnessScore, 50);
    assert.deepEqual(afterCreate.groundingSources, [
      { title: 'Good Source', url: 'https://example.org/vase' },
    ]);

    // Merge sharper incoming photo with higher story/score — old photo must remain in Storage & additionalPhotos.
    const photo2 = await uploadTreasurePhoto(member, houseId, 'vase-2.jpg');
    const upgraded = await member.call('submitOrMergeTreasure', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      treasure: {
        matchedExistingTreasureId: treasureId,
        title: 'McCoy Cobalt Vase',
        eraGuess: '1935',
        visualSummary: 'Signed McCoy pottery vase',
        historicalStory: 'Upgraded story after reading the stamp.',
        authenticityStatus: 'Confirmed Vintage',
        ageAndAuthenticityScore: 35,
        conversationSparkScore: 25,
        historicalStoryScore: 20,
        photos: [{ url: photo2.url, sharpness: 92 }],
      },
    });
    assert.equal(upgraded.data.merged, true);
    assert.equal(upgraded.data.promotedSharpPhoto, true);
    assert.equal(upgraded.data.title, 'McCoy Cobalt Vase');
    assert.equal(upgraded.data.coolnessScore, 80);

    const afterUpgrade = (await getDoc(doc(owner.db, 'houses', houseId, 'treasures', treasureId))).data();
    assert.equal(afterUpgrade.heroPhotoUrl, photo2.url);
    assert.equal(afterUpgrade.title, 'McCoy Cobalt Vase');
    assert.equal(afterUpgrade.eraGuess, '1935');
    assert.equal(afterUpgrade.historicalStory, 'Upgraded story after reading the stamp.');
    assert.equal(afterUpgrade.coolnessScore, 80);
    assert.ok(afterUpgrade.additionalPhotos.some((p) => p.url === photo1.url));
    const [photo1Exists] = await adminBucket.file(photo1.path).exists();
    assert.equal(photo1Exists, true, 'Older family photo must NOT be deleted from Storage');

    // photoOnly merge adds sharper photo without replacing title, story, or score.
    const photo3 = await uploadTreasurePhoto(member, houseId, 'vase-3.jpg');
    const photoOnlyRes = await member.call('submitOrMergeTreasure', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      treasure: {
        matchedExistingTreasureId: treasureId,
        photoOnly: true,
        title: 'Should Be Ignored',
        historicalStory: 'Should be ignored.',
        ageAndAuthenticityScore: 40,
        conversationSparkScore: 30,
        historicalStoryScore: 30,
        photos: [{ url: photo3.url, sharpness: 98 }],
      },
    });
    assert.equal(photoOnlyRes.data.merged, true);
    assert.equal(photoOnlyRes.data.title, 'McCoy Cobalt Vase');
    assert.equal(photoOnlyRes.data.coolnessScore, 80);

    const afterPhotoOnly = (await getDoc(doc(owner.db, 'houses', houseId, 'treasures', treasureId))).data();
    assert.equal(afterPhotoOnly.heroPhotoUrl, photo3.url);
    assert.equal(afterPhotoOnly.title, 'McCoy Cobalt Vase');
    assert.equal(afterPhotoOnly.historicalStory, 'Upgraded story after reading the stamp.');
    assert.equal(afterPhotoOnly.coolnessScore, 80);
    assert.ok(afterPhotoOnly.additionalPhotos.some((p) => p.url === photo1.url));
    assert.ok(afterPhotoOnly.additionalPhotos.some((p) => p.url === photo2.url));

    // Merging into a deleted matchedExistingTreasureId skips recreate and deletes orphaned incoming upload.
    const orphanPhoto = await uploadTreasurePhoto(member, houseId, 'orphan-after-delete.jpg');
    const skipped = await member.call('submitOrMergeTreasure', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      treasure: {
        matchedExistingTreasureId: 'non-existent-deleted-id',
        title: 'Ghost Item',
        ageAndAuthenticityScore: 25,
        conversationSparkScore: 20,
        historicalStoryScore: 10,
        photos: [{ url: orphanPhoto.url, sharpness: 88 }],
      },
    });
    assert.equal(skipped.data.skippedDeleted, true);
    assert.equal(skipped.data.merged, false);

    const ghostDoc = await adminDb
      .collection('houses')
      .doc(houseId)
      .collection('treasures')
      .doc('non-existent-deleted-id')
      .get();
    assert.equal(ghostDoc.exists, false);

    const [orphanExists] = await adminBucket.file(orphanPhoto.path).exists();
    assert.equal(orphanExists, false, 'Orphaned incoming upload should be deleted when skippedDeleted is true');
  });

  test('5. reserveResearchQuota denies non-members and enforces daily 150 cap atomically', async () => {
    await expectCallableError(
      outsider.call('reserveResearchQuota', { houseId }),
      'functions/permission-denied'
    );

    const first = await member.call('reserveResearchQuota', { houseId });
    assert.equal(first.data.allowed, true);
    assert.equal(first.data.usedToday, 1);
    assert.equal(first.data.limit, 150);

    const dayKey = new Date().toISOString().slice(0, 10);
    await adminDb.collection('rateLimits').doc(`research_quota_${houseId}_${dayKey}`).set({
      houseId,
      dayKey,
      count: 149,
    });

    const lastSlot = await owner.call('reserveResearchQuota', { houseId });
    assert.equal(lastSlot.data.allowed, true);
    assert.equal(lastSlot.data.usedToday, 150);

    await expectCallableError(
      member.call('reserveResearchQuota', { houseId }),
      'functions/resource-exhausted'
    );
  });

  test('6. deleteTreasure removes document, deletes Storage photos, and decrements treasureCount', async () => {
    const delPhoto1 = await uploadTreasurePhoto(owner, houseId, 'delete-me-1.jpg');
    const delPhoto2 = await uploadTreasurePhoto(member, houseId, 'delete-me-2.jpg');

    const created = await owner.call('submitOrMergeTreasure', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      treasure: {
        title: 'Temporary Clock',
        ageAndAuthenticityScore: 20,
        conversationSparkScore: 15,
        historicalStoryScore: 10,
        photos: [
          { url: delPhoto1.url, sharpness: 85 },
          { url: delPhoto2.url, sharpness: 72 },
        ],
      },
    });
    const delId = created.data.treasureId;

    const countBefore = (await adminDb.collection('houses').doc(houseId).get()).data().treasureCount;

    const delRes = await member.call('deleteTreasure', { houseId, treasureId: delId });
    assert.equal(delRes.data.deleted, true);

    const docAfter = await adminDb.collection('houses').doc(houseId).collection('treasures').doc(delId).get();
    assert.equal(docAfter.exists, false);

    const countAfter = (await adminDb.collection('houses').doc(houseId).get()).data().treasureCount;
    assert.equal(countAfter, countBefore - 1);

    const [p1Exists] = await adminBucket.file(delPhoto1.path).exists();
    const [p2Exists] = await adminBucket.file(delPhoto2.path).exists();
    assert.equal(p1Exists, false);
    assert.equal(p2Exists, false);
  });

  test('7. Firestore rules isolate house reads, block all client writes, and lock server-only collections', async () => {
    // Non-member denied reads on house, members, treasures.
    await expectRuleDenied(getDoc(doc(outsider.db, 'houses', houseId)), 'outsider get house');
    await expectRuleDenied(getDocs(collection(outsider.db, 'houses', houseId, 'members')), 'outsider list members');
    await expectRuleDenied(getDocs(collection(outsider.db, 'houses', houseId, 'treasures')), 'outsider list treasures');

    // Member allowed reads.
    const houseSnap = await getDoc(doc(member.db, 'houses', houseId));
    assert.equal(houseSnap.exists(), true);
    const membersSnap = await getDocs(collection(member.db, 'houses', houseId, 'members'));
    assert.ok(membersSnap.size >= 2);
    const treasuresSnap = await getDocs(collection(member.db, 'houses', houseId, 'treasures'));
    assert.ok(treasuresSnap.size >= 1);

    // All client writes denied everywhere.
    await expectRuleDenied(setDoc(doc(owner.db, 'houses', houseId), { nickname: 'Hacked' }), 'owner write house');
    await expectRuleDenied(
      setDoc(doc(owner.db, 'houses', houseId, 'members', outsider.uid), { role: 'member' }),
      'owner write member'
    );
    await expectRuleDenied(
      setDoc(doc(owner.db, 'houses', houseId, 'treasures', 'client-fake'), { title: 'Fake' }),
      'owner write treasure'
    );
    await expectRuleDenied(
      deleteDoc(doc(owner.db, 'houses', houseId, 'treasures', treasuresSnap.docs[0].id)),
      'owner delete treasure'
    );

    // /houseSecrets and /rateLimits denied read & write for everyone.
    await expectRuleDenied(getDoc(doc(owner.db, 'houseSecrets', houseId)), 'owner read houseSecrets');
    await expectRuleDenied(setDoc(doc(owner.db, 'houseSecrets', houseId), { fake: true }), 'owner write houseSecrets');
    await expectRuleDenied(getDoc(doc(owner.db, 'rateLimits', `join_${owner.uid}`)), 'owner read rateLimits');
    await expectRuleDenied(setDoc(doc(owner.db, 'rateLimits', 'custom'), { attempts: [] }), 'owner write rateLimits');
  });

  test('8. Storage rules enforce membership, uid-scoped create/delete, no overwrite, and no deleting others', async () => {
    const legacyPath = `houses/${houseId}/treasures/legacy-photo.jpg`;
    await adminBucket.file(legacyPath).save(Buffer.from(TINY_JPEG), {
      contentType: 'image/jpeg',
    });

    const ownerPhoto = await uploadTreasurePhoto(owner, houseId, 'rules-check.jpg');

    // Non-member denied read & create.
    await expectRuleDenied(
      getDownloadURL(storageRef(outsider.storage, ownerPhoto.path)),
      'outsider read storage'
    );
    await expectRuleDenied(
      uploadBytes(
        storageRef(outsider.storage, `houses/${houseId}/treasures/${outsider.uid}/nope.jpg`),
        TINY_JPEG,
        { contentType: 'image/jpeg' }
      ),
      'outsider create storage'
    );

    // Member can read both legacy and uid-scoped photos.
    assert.ok(await getDownloadURL(storageRef(member.storage, legacyPath)));
    assert.ok(await getDownloadURL(storageRef(member.storage, ownerPhoto.path)));

    // Member cannot create under another member's uid path.
    await expectRuleDenied(
      uploadBytes(
        storageRef(member.storage, `houses/${houseId}/treasures/${owner.uid}/spoof.jpg`),
        TINY_JPEG,
        { contentType: 'image/jpeg' }
      ),
      'member create under another uid'
    );

    // Overwriting (update) an existing object is DENIED even for its uploader.
    await expectRuleDenied(
      uploadBytes(ownerPhoto.ref, TINY_JPEG, { contentType: 'image/jpeg' }),
      'owner overwrite existing photo'
    );

    // Deleting another member's object is DENIED.
    await expectRuleDenied(
      deleteObject(storageRef(member.storage, ownerPhoto.path)),
      'member delete owner photo'
    );

    // Uploader CAN delete their own object (failed-save cleanup).
    await deleteObject(ownerPhoto.ref);
    const [existsAfter] = await adminBucket.file(ownerPhoto.path).exists();
    assert.equal(existsAfter, false);
    // Test 8 ends above; test 9 verifies AI preferredHero and soft detail photos through submitOrMergeTreasure.
  });

  test('9. submitOrMergeTreasure honors preferredHero on existing/incoming photos and keeps soft detail photos (sharpness >= 25)', async () => {
    const initialHero = await uploadTreasurePhoto(owner, houseId, 'pref-shot0.jpg');
    const softPortrait = await uploadTreasurePhoto(owner, houseId, 'pref-shot1.jpg');
    const softStamp = await uploadTreasurePhoto(owner, houseId, 'pref-stamp.jpg');
    const busierNew = await uploadTreasurePhoto(owner, houseId, 'pref-shot2.jpg');

    const created = await owner.call('submitOrMergeTreasure', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      treasure: {
        title: 'Porcelain Tea Cup',
        eraGuess: '1940s',
        visualSummary: 'White floral teacup',
        historicalStory: 'Initial story.',
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 30,
        conversationSparkScore: 20,
        historicalStoryScore: 15,
        photos: [
          { url: initialHero.url, sharpness: 66, isDetail: false },
          { url: softPortrait.url, sharpness: 56, isDetail: false },
          { url: softStamp.url, sharpness: 31, isDetail: true },
        ],
      },
    });
    const cupId = created.data.treasureId;
    const afterCreate = (await getDoc(doc(owner.db, 'houses', houseId, 'treasures', cupId))).data();
    assert.equal(afterCreate.heroPhotoUrl, initialHero.url);
    assert.ok(afterCreate.additionalPhotos.some((p) => p.url === softPortrait.url));
    assert.ok(
      afterCreate.additionalPhotos.some((p) => p.url === softStamp.url),
      'Soft underside stamp (sharpness 31, isDetail: true) must be kept'
    );

    // AI chooses existing additional softPortrait as preferredHero even though busierNew is sharper (78).
    const merged = await owner.call('submitOrMergeTreasure', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      treasure: {
        matchedExistingTreasureId: cupId,
        title: 'Porcelain Tea Cup',
        eraGuess: '1940s',
        visualSummary: 'White floral teacup',
        historicalStory: 'Updated story with maker mark.',
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 32,
        conversationSparkScore: 22,
        historicalStoryScore: 16,
        photos: [
          { url: softPortrait.url, sharpness: 56, isDetail: false, preferredHero: true },
          { url: busierNew.url, sharpness: 78, isDetail: false },
        ],
      },
    });
    assert.equal(merged.data.merged, true);
    const afterMerge = (await getDoc(doc(owner.db, 'houses', houseId, 'treasures', cupId))).data();
    assert.equal(afterMerge.heroPhotoUrl, softPortrait.url);
    assert.ok(afterMerge.additionalPhotos.some((p) => p.url === initialHero.url));
    assert.ok(afterMerge.additionalPhotos.some((p) => p.url === busierNew.url));
    assert.ok(afterMerge.additionalPhotos.some((p) => p.url === softStamp.url));
  });
});
