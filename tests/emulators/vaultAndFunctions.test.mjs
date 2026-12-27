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

async function uploadItemPhoto(client, houseId, fileName, bytes = TINY_JPEG) {
  const path = `houses/${houseId}/items/${client.uid}/${fileName}`;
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

  test('2. joinHouse returns unified oracle-free errors, allows joining a second house at location, and locks distant brute force', async () => {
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

    // Already-connected member gets unified oracle-free errors for wrong/distant codes,
    // and succeeds in joining a second family house while physically at its location.
    const otherOwner = await createSignedInClient('other-owner');
    const otherHouse = await otherOwner.call('createHouse', {
      nickname: 'Other Family House',
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    const memberWrongCodeErr = await expectCallableError(
      member.call('joinHouse', {
        sixDigitCode: otherHouse.data.sixDigitCode === '999998' ? '888887' : '999998',
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );
    const memberFarCodeErr = await expectCallableError(
      member.call('joinHouse', {
        sixDigitCode: otherHouse.data.sixDigitCode,
        lat: latOffsetMeters(500),
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );
    assert.equal(getErrorMessage(memberWrongCodeErr), GENERIC_JOIN_DENIED_MSG);
    assert.equal(getErrorMessage(memberFarCodeErr), GENERIC_JOIN_DENIED_MSG);

    const joinedSecond = await member.call('joinHouse', {
      sixDigitCode: otherHouse.data.sixDigitCode,
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    assert.equal(joinedSecond.data.houseId, otherHouse.data.houseId);

    const firstHouseRead = await getDoc(doc(member.db, 'houses', houseId));
    const secondHouseRead = await getDoc(doc(member.db, 'houses', otherHouse.data.houseId));
    assert.equal(firstHouseRead.exists(), true);
    assert.equal(secondHouseRead.exists(), true);

    // 20 distant failures lock a dedicated house for joining with the exact same generic permission-denied error.
    const lockOwner = await createSignedInClient('lock-owner');
    const lockTargetHouse = await lockOwner.call('createHouse', {
      nickname: 'Lockout Target House',
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    for (let u = 0; u < 4; u += 1) {
      const attacker = await createSignedInClient(`distant-${u}`);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const err = await expectCallableError(
          attacker.call('joinHouse', {
            sixDigitCode: lockTargetHouse.data.sixDigitCode,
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
        sixDigitCode: lockTargetHouse.data.sixDigitCode,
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

  test('4. submitOrMergeItem validates URLs, sanitizes sources, keeps old photos, supports photoOnly, and skips deleted targets', async () => {
    // Reject cross-house and external URLs.
    await expectCallableError(
      member.call('submitOrMergeItem', {
        houseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
        item: {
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
      member.call('submitOrMergeItem', {
        houseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
        item: {
          title: 'Cross House Photo',
          photos: [
            {
              url: `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/${encodeURIComponent(`houses/other-house/items/${member.uid}/stolen.jpg`)}?alt=media`,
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
    const photo1 = await uploadItemPhoto(owner, houseId, 'vase-1.jpg');
    const created = await owner.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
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
    const itemId = created.data.itemId;
    assert.equal(created.data.merged, false);
    assert.equal(created.data.skippedDeleted, false);

    const afterCreate = (await getDoc(doc(owner.db, 'houses', houseId, 'items', itemId))).data();
    assert.equal(afterCreate.historyScore, 50);
    assert.deepEqual(afterCreate.groundingSources, [
      { title: 'Good Source', url: 'https://example.org/vase' },
    ]);

    // Merge sharper incoming photo with higher story/score — old photo must remain in Storage & additionalPhotos.
    const photo2 = await uploadItemPhoto(member, houseId, 'vase-2.jpg');
    const upgraded = await member.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        matchedExistingItemId: itemId,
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
    assert.equal(upgraded.data.historyScore, 80);

    const afterUpgrade = (await getDoc(doc(owner.db, 'houses', houseId, 'items', itemId))).data();
    assert.equal(afterUpgrade.heroPhotoUrl, photo2.url);
    assert.equal(afterUpgrade.title, 'McCoy Cobalt Vase');
    assert.equal(afterUpgrade.eraGuess, '1935');
    assert.equal(afterUpgrade.historicalStory, 'Upgraded story after reading the stamp.');
    assert.equal(afterUpgrade.historyScore, 80);
    assert.ok(afterUpgrade.additionalPhotos.some((p) => p.url === photo1.url));
    const [photo1Exists] = await adminBucket.file(photo1.path).exists();
    assert.equal(photo1Exists, true, 'Older family photo must NOT be deleted from Storage');

    // photoOnly merge adds sharper photo without replacing title, story, or score.
    const photo3 = await uploadItemPhoto(member, houseId, 'vase-3.jpg');
    const photoOnlyRes = await member.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        matchedExistingItemId: itemId,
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
    assert.equal(photoOnlyRes.data.historyScore, 80);

    const afterPhotoOnly = (await getDoc(doc(owner.db, 'houses', houseId, 'items', itemId))).data();
    assert.equal(afterPhotoOnly.heroPhotoUrl, photo3.url);
    assert.equal(afterPhotoOnly.title, 'McCoy Cobalt Vase');
    assert.equal(afterPhotoOnly.historicalStory, 'Upgraded story after reading the stamp.');
    assert.equal(afterPhotoOnly.historyScore, 80);
    assert.ok(afterPhotoOnly.additionalPhotos.some((p) => p.url === photo1.url));
    assert.ok(afterPhotoOnly.additionalPhotos.some((p) => p.url === photo2.url));

    // Merging into a deleted matchedExistingItemId skips recreate and deletes orphaned incoming upload.
    const orphanPhoto = await uploadItemPhoto(member, houseId, 'orphan-after-delete.jpg');
    const skipped = await member.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        matchedExistingItemId: 'non-existent-deleted-id',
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
      .collection('items')
      .doc('non-existent-deleted-id')
      .get();
    assert.equal(ghostDoc.exists, false);

    const [orphanExists] = await adminBucket.file(orphanPhoto.path).exists();
    assert.equal(orphanExists, false, 'Orphaned incoming upload should be deleted when skippedDeleted is true');
  });

  test('5. reserveResearchQuota denies non-members and enforces daily 30 cap per house atomically', async () => {
    await expectCallableError(
      outsider.call('reserveResearchQuota', { houseId }),
      'functions/permission-denied'
    );

    const first = await member.call('reserveResearchQuota', { houseId });
    assert.equal(first.data.allowed, true);
    assert.equal(first.data.usedToday, 1);
    assert.equal(first.data.limit, 30);

    const dayKey = new Date().toISOString().slice(0, 10);
    await adminDb.collection('rateLimits').doc(`research_quota_${houseId}_${dayKey}`).set({
      houseId,
      dayKey,
      count: 29,
    });

    const lastSlot = await owner.call('reserveResearchQuota', { houseId });
    assert.equal(lastSlot.data.allowed, true);
    assert.equal(lastSlot.data.usedToday, 30);
    assert.equal(lastSlot.data.limit, 30);

    await expectCallableError(
      member.call('reserveResearchQuota', { houseId }),
      'functions/resource-exhausted'
    );
  });

  test('6. deleteItem removes document, deletes Storage photos, and decrements itemCount', async () => {
    const delPhoto1 = await uploadItemPhoto(owner, houseId, 'delete-me-1.jpg');
    const delPhoto2 = await uploadItemPhoto(member, houseId, 'delete-me-2.jpg');

    const created = await owner.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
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
    const delId = created.data.itemId;

    const countBefore = (await adminDb.collection('houses').doc(houseId).get()).data().itemCount;

    const delRes = await member.call('deleteItem', { houseId, itemId: delId });
    assert.equal(delRes.data.deleted, true);

    const docAfter = await adminDb.collection('houses').doc(houseId).collection('items').doc(delId).get();
    assert.equal(docAfter.exists, false);

    const countAfter = (await adminDb.collection('houses').doc(houseId).get()).data().itemCount;
    assert.equal(countAfter, countBefore - 1);

    const [p1Exists] = await adminBucket.file(delPhoto1.path).exists();
    const [p2Exists] = await adminBucket.file(delPhoto2.path).exists();
    assert.equal(p1Exists, false);
    assert.equal(p2Exists, false);
  });

  test('7. Firestore rules isolate house reads, block all client writes, and lock server-only collections', async () => {
    // Non-member denied reads on house, members, items.
    await expectRuleDenied(getDoc(doc(outsider.db, 'houses', houseId)), 'outsider get house');
    await expectRuleDenied(getDocs(collection(outsider.db, 'houses', houseId, 'members')), 'outsider list members');
    await expectRuleDenied(getDocs(collection(outsider.db, 'houses', houseId, 'items')), 'outsider list items');

    // Member allowed reads.
    const houseSnap = await getDoc(doc(member.db, 'houses', houseId));
    assert.equal(houseSnap.exists(), true);
    const membersSnap = await getDocs(collection(member.db, 'houses', houseId, 'members'));
    assert.ok(membersSnap.size >= 2);
    const itemsSnap = await getDocs(collection(member.db, 'houses', houseId, 'items'));
    assert.ok(itemsSnap.size >= 1);

    // All client writes denied everywhere.
    await expectRuleDenied(setDoc(doc(owner.db, 'houses', houseId), { nickname: 'Hacked' }), 'owner write house');
    await expectRuleDenied(
      setDoc(doc(owner.db, 'houses', houseId, 'members', outsider.uid), { role: 'member' }),
      'owner write member'
    );
    await expectRuleDenied(
      setDoc(doc(owner.db, 'houses', houseId, 'items', 'client-fake'), { title: 'Fake' }),
      'owner write item'
    );
    await expectRuleDenied(
      deleteDoc(doc(owner.db, 'houses', houseId, 'items', itemsSnap.docs[0].id)),
      'owner delete item'
    );

    // /houseSecrets and /rateLimits denied read & write for everyone.
    await expectRuleDenied(getDoc(doc(owner.db, 'houseSecrets', houseId)), 'owner read houseSecrets');
    await expectRuleDenied(setDoc(doc(owner.db, 'houseSecrets', houseId), { fake: true }), 'owner write houseSecrets');
    await expectRuleDenied(getDoc(doc(owner.db, 'rateLimits', `join_${owner.uid}`)), 'owner read rateLimits');
    await expectRuleDenied(setDoc(doc(owner.db, 'rateLimits', 'custom'), { attempts: [] }), 'owner write rateLimits');
  });

  test('8. Storage rules enforce membership, uid-scoped create/delete, no overwrite, and no deleting others', async () => {
    const ownerPhoto = await uploadItemPhoto(owner, houseId, 'rules-check.jpg');

    // Non-member denied read & create.
    await expectRuleDenied(
      getDownloadURL(storageRef(outsider.storage, ownerPhoto.path)),
      'outsider read storage'
    );
    await expectRuleDenied(
      uploadBytes(
        storageRef(outsider.storage, `houses/${houseId}/items/${outsider.uid}/nope.jpg`),
        TINY_JPEG,
        { contentType: 'image/jpeg' }
      ),
      'outsider create storage'
    );

    // Member can read uid-scoped photos.
    assert.ok(await getDownloadURL(storageRef(member.storage, ownerPhoto.path)));

    // Member cannot create under another member's uid path.
    await expectRuleDenied(
      uploadBytes(
        storageRef(member.storage, `houses/${houseId}/items/${owner.uid}/spoof.jpg`),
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
    // Test 8 ends above; test 9 verifies AI preferredHero and soft detail photos through submitOrMergeItem.
  });

  test('9. submitOrMergeItem honors preferredHero on existing/incoming photos and keeps soft detail photos (sharpness >= 25)', async () => {
    const initialHero = await uploadItemPhoto(owner, houseId, 'pref-shot0.jpg');
    const softPortrait = await uploadItemPhoto(owner, houseId, 'pref-shot1.jpg');
    const softStamp = await uploadItemPhoto(owner, houseId, 'pref-stamp.jpg');
    const busierNew = await uploadItemPhoto(owner, houseId, 'pref-shot2.jpg');

    const created = await owner.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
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
    const cupId = created.data.itemId;
    const afterCreate = (await getDoc(doc(owner.db, 'houses', houseId, 'items', cupId))).data();
    assert.equal(afterCreate.heroPhotoUrl, initialHero.url);
    assert.ok(afterCreate.additionalPhotos.some((p) => p.url === softPortrait.url));
    assert.ok(
      afterCreate.additionalPhotos.some((p) => p.url === softStamp.url),
      'Soft underside stamp (sharpness 31, isDetail: true) must be kept'
    );

    // AI chooses existing additional softPortrait as preferredHero even though busierNew is sharper (78).
    const merged = await owner.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        matchedExistingItemId: cupId,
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
    const afterMerge = (await getDoc(doc(owner.db, 'houses', houseId, 'items', cupId))).data();
    assert.equal(afterMerge.heroPhotoUrl, softPortrait.url);
    assert.ok(afterMerge.additionalPhotos.some((p) => p.url === initialHero.url));
    assert.ok(afterMerge.additionalPhotos.some((p) => p.url === busierNew.url));
    assert.ok(afterMerge.additionalPhotos.some((p) => p.url === softStamp.url));

    // Blurry placeholder first-shot hero (sharpness 37.0 < 45) is dropped from additionalPhotos
    // and deleted from Cloud Storage once a crisp overview (60.7) replaces it.
    const blurryFirst = await uploadItemPhoto(owner, houseId, 'panel-blurry-0.jpg');
    const crispSecond = await uploadItemPhoto(owner, houseId, 'panel-crisp-1.jpg');
    const panelCreated = await owner.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        title: 'Stained Glass Panel',
        eraGuess: '1980s',
        visualSummary: 'Arched stained glass panel',
        historicalStory: 'Initial story.',
        authenticityStatus: 'Reproduction with a Great Story',
        ageAndAuthenticityScore: 20,
        conversationSparkScore: 31,
        historicalStoryScore: 18,
        photos: [{ url: blurryFirst.url, sharpness: 37.0, isDetail: false }],
      },
    });
    const panelId = panelCreated.data.itemId;
    await owner.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        matchedExistingItemId: panelId,
        title: 'Stained Glass Panel',
        eraGuess: '1980s',
        visualSummary: 'Arched stained glass panel',
        historicalStory: 'Clearer story.',
        authenticityStatus: 'Reproduction with a Great Story',
        ageAndAuthenticityScore: 20,
        conversationSparkScore: 31,
        historicalStoryScore: 18,
        photos: [{ url: crispSecond.url, sharpness: 60.7, isDetail: false }],
      },
    });
    const panelAfter = (await getDoc(doc(owner.db, 'houses', houseId, 'items', panelId))).data();
    assert.equal(panelAfter.heroPhotoUrl, crispSecond.url);
    assert.equal(panelAfter.additionalPhotos.length, 0);
    const [blurryStillInStorage] = await adminBucket.file(blurryFirst.path).exists();
    const [crispStillInStorage] = await adminBucket.file(crispSecond.path).exists();
    assert.equal(blurryStillInStorage, false, 'Replaced blurry hero (< 45) should be deleted from Storage');
    assert.equal(crispStillInStorage, true, 'Promoted crisp hero should remain in Storage');

    // Single-user draft overview replacement (replaceExistingHero: true) drops even a >= 45 first draft (54 -> 84)
    // and cleans up Storage, while NEVER deleting owner's photo if a second relative (member) scans later,
    // and aiCurated: true preserves smooth low-texture porcelain secondary angles (34).
    const chairDraft54 = await uploadItemPhoto(owner, houseId, 'chair-draft-54.jpg');
    const chairCloser84 = await uploadItemPhoto(owner, houseId, 'chair-closer-84.jpg');
    const chairMember92 = await uploadItemPhoto(member, houseId, 'chair-member-92.jpg');
    const porcelainSide34 = await uploadItemPhoto(member, houseId, 'chair-smooth-detail-34.jpg');

    const chairCreated = await owner.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        title: 'Ladder-Back Chair',
        eraGuess: '1890s',
        visualSummary: 'Rush-seat ladder-back chair',
        historicalStory: 'Initial draft.',
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 34,
        conversationSparkScore: 22,
        historicalStoryScore: 15,
        photos: [{ url: chairDraft54.url, sharpness: 54, isDetail: false }],
      },
    });
    const chairId = chairCreated.data.itemId;

    await owner.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        matchedExistingItemId: chairId,
        photoOnly: true,
        replaceExistingHero: true,
        title: 'Ladder-Back Chair',
        photos: [{ url: chairCloser84.url, sharpness: 84, isDetail: false }],
      },
    });
    const chairAfterSingleUserReplace = (
      await getDoc(doc(owner.db, 'houses', houseId, 'items', chairId))
    ).data();
    assert.equal(chairAfterSingleUserReplace.heroPhotoUrl, chairCloser84.url);
    assert.equal(chairAfterSingleUserReplace.additionalPhotos.length, 0);
    const [draft54Exists] = await adminBucket.file(chairDraft54.path).exists();
    assert.equal(draft54Exists, false, 'Superseded single-user draft overview should be deleted');

    // Second family member submits with replaceExistingHero: true + aiCurated: true + smooth angle (34):
    // owner's chairCloser84 MUST NOT be deleted by another relative, and smooth angle (34) is preserved!
    await member.call('submitOrMergeItem', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        matchedExistingItemId: chairId,
        aiCurated: true,
        replaceExistingHero: true,
        title: 'Ladder-Back Chair',
        eraGuess: '1890s',
        visualSummary: 'Rush-seat ladder-back chair',
        historicalStory: 'Updated with second angle.',
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 36,
        conversationSparkScore: 24,
        historicalStoryScore: 16,
        photos: [
          { url: chairMember92.url, sharpness: 92, isDetail: false },
          { url: porcelainSide34.url, sharpness: 34, isDetail: false },
        ],
      },
    });
    const chairAfterMember = (
      await getDoc(doc(owner.db, 'houses', houseId, 'items', chairId))
    ).data();
    assert.equal(chairAfterMember.heroPhotoUrl, chairMember92.url);
    assert.ok(
      chairAfterMember.additionalPhotos.some((p) => p.url === chairCloser84.url),
      'Another relative must never delete owner photo even if replaceExistingHero was requested'
    );
    assert.ok(
      chairAfterMember.additionalPhotos.some((p) => p.url === porcelainSide34.url),
      'AI-curated smooth low-texture angle (34) must be preserved'
    );
  });

  test('10. createHouse validates inputs, allows multiple houses up to 10-house cap, and verifyScanProximity checks membership & radius', async () => {
    const noAppCheckCreator = await createSignedInClient('create-no-app-check', {
      withAppCheck: false,
    });
    await expectCallableError(
      noAppCheckCreator.call('createHouse', {
        nickname: 'No App Check House',
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/unauthenticated'
    );

    const validator = await createSignedInClient('create-validator');
    await expectCallableError(
      validator.call('createHouse', {
        nickname: 'Valid Name',
        lat: 120,
        lng: 0,
      }),
      'functions/invalid-argument'
    );
    await expectCallableError(
      validator.call('createHouse', {
        nickname: 'X',
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/invalid-argument'
    );

    const secondHouse = await owner.call('createHouse', {
      nickname: 'Grandpa Second House',
      lat: latOffsetMeters(5_000),
      lng: HOME_LNG,
    });
    assert.ok(secondHouse.data.houseId);
    const ownerMemberships = await getDocs(
      collection(owner.db, 'users', owner.uid, 'houseMemberships')
    );
    assert.ok(ownerMemberships.docs.some((d) => d.id === houseId));
    assert.ok(ownerMemberships.docs.some((d) => d.id === secondHouse.data.houseId));

    const cappedCreator = await createSignedInClient('create-capped');
    const seedBatch = adminDb.batch();
    for (let i = 0; i < 10; i += 1) {
      seedBatch.set(
        adminDb.collection('users').doc(cappedCreator.uid).collection('houseMemberships').doc(`h_${i}`),
        { houseId: `h_${i}`, nickname: `House ${i}`, role: 'member' }
      );
    }
    await seedBatch.commit();

    await expectCallableError(
      cappedCreator.call('createHouse', {
        nickname: 'Eleventh House',
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/resource-exhausted'
    );
    await expectCallableError(
      cappedCreator.call('joinHouse', {
        sixDigitCode,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/resource-exhausted'
    );

    await expectCallableError(
      outsider.call('verifyScanProximity', {
        houseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );

    const allowedHere = await member.call('verifyScanProximity', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    assert.equal(allowedHere.data.allowed, true);

    const deniedFar = await member.call('verifyScanProximity', {
      houseId,
      lat: latOffsetMeters(240),
      lng: HOME_LNG,
    });
    assert.equal(deniedFar.data.allowed, false);
  });

  test('11. getHouseInviteCode enforces membership and 150m radius', async () => {
    await expectCallableError(
      outsider.call('getHouseInviteCode', {
        houseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );

    await expectCallableError(
      member.call('getHouseInviteCode', {
        houseId,
        lat: latOffsetMeters(300),
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );

    const memberCode = await member.call('getHouseInviteCode', {
      houseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    assert.equal(memberCode.data.sixDigitCode, sixDigitCode);
  });

  test('12. mergeFamilyHouses enforces security checks, merges items/members, and relocates Storage photos', async () => {
    const ownerA = await createSignedInClient('merge-owner-a');
    const memberA = await createSignedInClient('merge-member-a');
    const ownerB = await createSignedInClient('merge-owner-b');
    const distantOwner = await createSignedInClient('merge-distant-owner');

    const houseARes = await ownerA.call('createHouse', {
      nickname: 'Merge House A',
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    const houseAId = houseARes.data.houseId;
    const codeA = houseARes.data.sixDigitCode;
    await memberA.call('joinHouse', {
      sixDigitCode: codeA,
      lat: HOME_LAT,
      lng: HOME_LNG,
    });

    const houseBRes = await ownerB.call('createHouse', {
      nickname: 'Merge House B',
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    const houseBId = houseBRes.data.houseId;
    const codeB = houseBRes.data.sixDigitCode;

    const distantRes = await distantOwner.call('createHouse', {
      nickname: 'Distant House',
      lat: latOffsetMeters(600),
      lng: HOME_LNG,
    });
    const distantCode = distantRes.data.sixDigitCode;

    const heroA = await uploadItemPhoto(ownerA, houseAId, 'hero-a.jpg');
    const detailA = await uploadItemPhoto(ownerA, houseAId, 'detail-a.jpg');
    await ownerA.call('submitOrMergeItem', {
      houseId: houseAId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        title: 'Moved Brass Lantern',
        ageAndAuthenticityScore: 30,
        conversationSparkScore: 20,
        historicalStoryScore: 15,
        photos: [
          { url: heroA.url, sharpness: 80, isDetail: false },
          { url: detailA.url, sharpness: 45, isDetail: true },
        ],
      },
    });

    const heroB1 = await uploadItemPhoto(ownerB, houseBId, 'hero-b1.jpg');
    const heroB2 = await uploadItemPhoto(ownerB, houseBId, 'hero-b2.jpg');
    await ownerB.call('submitOrMergeItem', {
      houseId: houseBId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        title: 'Target Item 1',
        ageAndAuthenticityScore: 32,
        conversationSparkScore: 22,
        historicalStoryScore: 16,
        photos: [{ url: heroB1.url, sharpness: 82, isDetail: false }],
      },
    });
    await ownerB.call('submitOrMergeItem', {
      houseId: houseBId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        title: 'Target Item 2',
        ageAndAuthenticityScore: 28,
        conversationSparkScore: 18,
        historicalStoryScore: 12,
        photos: [{ url: heroB2.url, sharpness: 78, isDetail: false }],
      },
    });

    const wrongCodeA = codeA === '111111' ? '222222' : '111111';
    const wrongCodeB = [codeA, codeB, distantCode].includes('333333') ? '444444' : '333333';

    await expectCallableError(
      outsider.call('mergeFamilyHouses', {
        currentHouseId: houseAId,
        currentHouseCode: codeA,
        otherHouseCode: codeB,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );
    await expectCallableError(
      ownerA.call('mergeFamilyHouses', {
        currentHouseId: houseAId,
        currentHouseCode: wrongCodeA,
        otherHouseCode: codeB,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );
    await expectCallableError(
      ownerA.call('mergeFamilyHouses', {
        currentHouseId: houseAId,
        currentHouseCode: codeA,
        otherHouseCode: codeB,
        lat: latOffsetMeters(400),
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );

    const wrongOtherErr = await expectCallableError(
      ownerA.call('mergeFamilyHouses', {
        currentHouseId: houseAId,
        currentHouseCode: codeA,
        otherHouseCode: wrongCodeB,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );
    const distantOtherErr = await expectCallableError(
      ownerA.call('mergeFamilyHouses', {
        currentHouseId: houseAId,
        currentHouseCode: codeA,
        otherHouseCode: distantCode,
        lat: HOME_LAT,
        lng: HOME_LNG,
      }),
      'functions/permission-denied'
    );
    assert.equal(getErrorMessage(wrongOtherErr), getErrorMessage(distantOtherErr));

    const merged = await ownerA.call('mergeFamilyHouses', {
      currentHouseId: houseAId,
      currentHouseCode: codeA,
      otherHouseCode: codeB,
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    assert.equal(merged.data.houseId, houseBId);
    assert.equal(merged.data.movedItems, 1);

    const houseAAfter = await adminDb.collection('houses').doc(houseAId).get();
    const secretAAfter = await adminDb.collection('houseSecrets').doc(houseAId).get();
    assert.equal(houseAAfter.exists, false);
    assert.equal(secretAAfter.exists, false);

    const houseBAfter = (await adminDb.collection('houses').doc(houseBId).get()).data();
    assert.equal(houseBAfter.itemCount, 3);
    assert.equal(houseBAfter.memberCount, 3);

    const ownerAMembership = await adminDb
      .collection('users')
      .doc(ownerA.uid)
      .collection('houseMemberships')
      .get();
    const memberAMembership = await adminDb
      .collection('users')
      .doc(memberA.uid)
      .collection('houseMemberships')
      .get();
    assert.deepEqual(
      ownerAMembership.docs.map((d) => d.id),
      [houseBId]
    );
    assert.deepEqual(
      memberAMembership.docs.map((d) => d.id),
      [houseBId]
    );

    const memberAItems = await getDocs(collection(memberA.db, 'houses', houseBId, 'items'));
    assert.equal(memberAItems.size, 3);

    const moved = memberAItems.docs
      .map((d) => d.data())
      .find((t) => t.title === 'Moved Brass Lantern');
    assert.ok(moved, 'Moved item should exist in target house');

    const encodedTargetPrefix = encodeURIComponent(`houses/${houseBId}/items/`);
    assert.ok(
      moved.heroPhotoUrl.includes(encodedTargetPrefix),
      `Expected heroPhotoUrl to contain ${encodedTargetPrefix}, got ${moved.heroPhotoUrl}`
    );
    assert.ok(
      moved.additionalPhotos[0].url.includes(encodedTargetPrefix),
      `Expected detail photo url to contain ${encodedTargetPrefix}, got ${moved.additionalPhotos[0].url}`
    );
    assert.equal(moved.heroPhotoUrl.includes(houseAId), false);
    assert.equal(moved.additionalPhotos[0].url.includes(houseAId), false);

    const [oldHeroExists] = await adminBucket.file(heroA.path).exists();
    const [oldDetailExists] = await adminBucket.file(detailA.path).exists();
    assert.equal(oldHeroExists, false, 'Old hero file in source house should be deleted');
    assert.equal(oldDetailExists, false, 'Old detail file in source house should be deleted');

    const newHeroPath = heroA.path.replace(`houses/${houseAId}/`, `houses/${houseBId}/`);
    const newDetailPath = detailA.path.replace(`houses/${houseAId}/`, `houses/${houseBId}/`);
    const [newHeroExists] = await adminBucket.file(newHeroPath).exists();
    const [newDetailExists] = await adminBucket.file(newDetailPath).exists();
    assert.equal(newHeroExists, true, 'Relocated hero file should exist in target house');
    assert.equal(newDetailExists, true, 'Relocated detail file should exist in target house');

    const relocatedFetch = await fetch(moved.heroPhotoUrl);
    assert.equal(relocatedFetch.status, 200);
  });

  test('13. submitOrMergeItem & deleteItem enforce membership, radius, 5-additional cap, and concurrent merge race', async () => {
    const edgeOwner = await createSignedInClient('edge-owner');
    const edgeMember = await createSignedInClient('edge-member');
    const edgeHouseRes = await edgeOwner.call('createHouse', {
      nickname: 'Edge Case House',
      lat: HOME_LAT,
      lng: HOME_LNG,
    });
    const edgeHouseId = edgeHouseRes.data.houseId;
    await edgeMember.call('joinHouse', {
      sixDigitCode: edgeHouseRes.data.sixDigitCode,
      lat: HOME_LAT,
      lng: HOME_LNG,
    });

    await expectCallableError(
      outsider.call('submitOrMergeItem', {
        houseId: edgeHouseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
        item: {
          title: 'Outsider Attempt',
          ageAndAuthenticityScore: 20,
          conversationSparkScore: 15,
          historicalStoryScore: 10,
          photos: [],
        },
      }),
      'functions/permission-denied'
    );

    await expectCallableError(
      edgeMember.call('submitOrMergeItem', {
        houseId: edgeHouseId,
        lat: latOffsetMeters(300),
        lng: HOME_LNG,
        item: {
          title: 'Too Far Attempt',
          ageAndAuthenticityScore: 20,
          conversationSparkScore: 15,
          historicalStoryScore: 10,
          photos: [],
        },
      }),
      'functions/permission-denied'
    );

    const elevenPhotos = await Promise.all(
      Array.from({ length: 11 }, async (_, i) => {
        const sharpness = 90 - i;
        const uploaded = await uploadItemPhoto(edgeOwner, edgeHouseId, `cap-${sharpness}.jpg`);
        return { ...uploaded, sharpness };
      })
    );

    const cappedRes = await edgeOwner.call('submitOrMergeItem', {
      houseId: edgeHouseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        title: 'Eleven Photo Bowl',
        ageAndAuthenticityScore: 30,
        conversationSparkScore: 20,
        historicalStoryScore: 15,
        photos: elevenPhotos.map((p) => ({ url: p.url, sharpness: p.sharpness })),
      },
    });
    const cappedId = cappedRes.data.itemId;

    await expectCallableError(
      outsider.call('deleteItem', {
        houseId: edgeHouseId,
        itemId: cappedId,
      }),
      'functions/permission-denied'
    );

    const cappedDoc = (
      await adminDb.collection('houses').doc(edgeHouseId).collection('items').doc(cappedId).get()
    ).data();
    assert.equal(cappedDoc.heroPhotoUrl, elevenPhotos[0].url);
    assert.equal(cappedDoc.additionalPhotos.length, 5);

    for (const kept of elevenPhotos.slice(0, 6)) {
      const [exists] = await adminBucket.file(kept.path).exists();
      assert.equal(exists, true, `Kept photo sharpness=${kept.sharpness} should exist`);
    }
    for (const dropped of elevenPhotos.slice(6)) {
      const [exists] = await adminBucket.file(dropped.path).exists();
      assert.equal(exists, false, `Overflow photo sharpness=${dropped.sharpness} should be deleted`);
    }

    // Concurrent merge race on the same item.
    const basePhoto = await uploadItemPhoto(edgeOwner, edgeHouseId, 'race-base.jpg');
    const baseRes = await edgeOwner.call('submitOrMergeItem', {
      houseId: edgeHouseId,
      lat: HOME_LAT,
      lng: HOME_LNG,
      item: {
        title: 'Race Pocket Watch',
        ageAndAuthenticityScore: 25,
        conversationSparkScore: 20,
        historicalStoryScore: 10,
        photos: [{ url: basePhoto.url, sharpness: 60, isDetail: false }],
      },
    });
    const raceId = baseRes.data.itemId;

    const pOwner = await uploadItemPhoto(edgeOwner, edgeHouseId, 'race-owner-detail.jpg');
    const pMember = await uploadItemPhoto(edgeMember, edgeHouseId, 'race-member-hero.jpg');

    const [ownerMerge, memberMerge] = await Promise.all([
      edgeOwner.call('submitOrMergeItem', {
        houseId: edgeHouseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
        item: {
          matchedExistingItemId: raceId,
          title: 'Race Pocket Watch',
          ageAndAuthenticityScore: 30,
          conversationSparkScore: 22,
          historicalStoryScore: 12,
          photos: [{ url: pOwner.url, sharpness: 75, isDetail: true }],
        },
      }),
      edgeMember.call('submitOrMergeItem', {
        houseId: edgeHouseId,
        lat: HOME_LAT,
        lng: HOME_LNG,
        item: {
          matchedExistingItemId: raceId,
          title: 'Race Pocket Watch',
          ageAndAuthenticityScore: 35,
          conversationSparkScore: 25,
          historicalStoryScore: 15,
          photos: [{ url: pMember.url, sharpness: 94, isDetail: false }],
        },
      }),
    ]);
    assert.equal(ownerMerge.data.merged, true);
    assert.equal(memberMerge.data.merged, true);

    const raceDoc = (
      await adminDb.collection('houses').doc(edgeHouseId).collection('items').doc(raceId).get()
    ).data();
    assert.equal(raceDoc.heroPhotoUrl, pMember.url);
    assert.ok(raceDoc.additionalPhotos.some((p) => p.url === basePhoto.url));
    assert.ok(raceDoc.additionalPhotos.some((p) => p.url === pOwner.url));
    const contributorUids = new Set(raceDoc.contributors.map((c) => c.uid));
    assert.equal(contributorUids.has(edgeOwner.uid), true);
    assert.equal(contributorUids.has(edgeMember.uid), true);
  });

  test('14. reportClientDiagnostic works without App Check or Auth and caps batch at 10 events', async () => {
    const rawApp = initClientApp(
      {
        apiKey: 'demo-api-key',
        authDomain: `${PROJECT_ID}.firebaseapp.com`,
        projectId: PROJECT_ID,
        storageBucket: STORAGE_BUCKET,
        appId: '1:000000000000:web:emulator',
      },
      'raw-diag-client'
    );
    clientApps.push(rawApp);

    const rawFunctions = getFunctions(rawApp, 'us-central1');
    connectFunctionsEmulator(rawFunctions, '127.0.0.1', 5001);

    const events = Array.from({ length: 14 }, (_, i) => ({
      level: i % 2 === 0 ? 'warn' : 'error',
      context: `diag_test_${i}`,
      message: `Test diagnostic message ${i}`,
      code: i % 2 === 0 ? 'warn/test' : 'err/test',
      repeatCount: i,
      clientTime: new Date().toISOString(),
    }));

    const res = await httpsCallable(rawFunctions, 'reportClientDiagnostic')({
      events,
      env: { ua: 'test-runner', screen: '390x844', online: true },
    });
    assert.deepEqual(res.data, { logged: true, count: 10 });
  });

  test('15. submitOrMergeItem(fromPhotoUpload) allows verified member upload and preserves smooth angles while denying outsiders', async () => {
    // Non-members are strictly denied even with fromPhotoUpload: true!
    await expectCallableError(
      outsider.call('submitOrMergeItem', {
        houseId,
        fromPhotoUpload: true,
        item: {
          title: 'Outsider Upload Attempt',
          ageAndAuthenticityScore: 20,
          conversationSparkScore: 15,
          historicalStoryScore: 10,
          photos: [],
        },
      }),
      'functions/permission-denied'
    );

    // Verified member can save uploaded photo cluster without live browser lat/lng,
    // and smooth-surface secondary uploaded angles (sharpness 31 alongside sharpness 86) are preserved.
    const upHero = await uploadItemPhoto(member, houseId, 'upload-hero-clean.jpg');
    const upBusy = await uploadItemPhoto(member, houseId, 'upload-side-busy.jpg');
    const upSmooth = await uploadItemPhoto(member, houseId, 'upload-smooth-back.jpg');

    const uploadedSave = await member.call('submitOrMergeItem', {
      houseId,
      fromPhotoUpload: true,
      item: {
        title: 'Uploaded Silver Teapot',
        eraGuess: '1910s',
        visualSummary: 'Repousse silver teapot',
        historicalStory: 'Researched from uploaded photo cluster.',
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 36,
        conversationSparkScore: 26,
        historicalStoryScore: 16,
        photos: [
          { url: upHero.url, sharpness: 48, isDetail: false, preferredHero: true },
          { url: upBusy.url, sharpness: 86, isDetail: false },
          { url: upSmooth.url, sharpness: 31, isDetail: false },
        ],
      },
    });
    assert.equal(uploadedSave.data.merged, false);
    const savedDoc = (
      await getDoc(doc(member.db, 'houses', houseId, 'items', uploadedSave.data.itemId))
    ).data();
    assert.equal(savedDoc.heroPhotoUrl, upHero.url);
    assert.equal(savedDoc.additionalPhotos.length, 2);
    assert.ok(savedDoc.additionalPhotos.some((p) => p.url === upBusy.url));
    assert.ok(savedDoc.additionalPhotos.some((p) => p.url === upSmooth.url));
  });
});
