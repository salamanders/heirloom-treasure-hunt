import { describe, expect, it } from 'vitest';
import {
  RestingPhoneDetector,
  RollingSharpFrameBuffer,
  classifyCandidateSelection,
  computeBoxIoU,
  computeLaplacianSharpness,
  computeScenePerceptualHash,
  didCameraPanFromAnchor,
  sceneHashDistance,
} from '../vision/frameAnalyzer';
import {
  MAX_GROUNDING_SOURCES,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  mergeItemPhotos,
  rankHouseItems,
  removeItemFromList,
} from '../services/historyMerge';
import {
  parseBoundingBox2D,
  parseHistorianResponse,
  parseScoutResponse,
} from '../services/aiCascade';
import { BackgroundResearchQueue } from '../services/backgroundResearch';
import type { ScoutCandidate, HistoryItem } from '../types/history';

function makeCheckerboard(size: number, blurPasses: number): Uint8ClampedArray {
  const gray = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      gray[y * size + x] = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0 ? 240 : 20;
    }
  }
  for (let pass = 0; pass < blurPasses; pass++) {
    const next = new Float32Array(gray);
    for (let y = 1; y < size - 1; y++) {
      for (let x = 1; x < size - 1; x++) {
        const i = y * size + x;
        next[i] =
          (gray[i] +
            gray[i - 1] +
            gray[i + 1] +
            gray[i - size] +
            gray[i + size]) /
          5;
      }
    }
    gray.set(next);
  }
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const v = Math.round(gray[i]);
    rgba[i * 4] = v;
    rgba[i * 4 + 1] = v;
    rgba[i * 4 + 2] = v;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

describe('Stage 0 vision engine', () => {
  it('scores crisp images sharper than blurred images and picks the sharpest burst frame', () => {
    const sharpScore = computeLaplacianSharpness(makeCheckerboard(64, 0), 64, 64);
    const blurredScore = computeLaplacianSharpness(makeCheckerboard(64, 6), 64, 64);
    expect(sharpScore).toBeGreaterThan(blurredScore + 20);

    const buffer = new RollingSharpFrameBuffer(4);
    const gray = new Uint8Array(64).fill(120);
    buffer.push({ dataUrl: 'blurry', sharpnessScore: 18, capturedAtMs: 1, smallGray: gray });
    buffer.push({ dataUrl: 'sharpest', sharpnessScore: 84, capturedAtMs: 2, smallGray: gray });
    buffer.push({ dataUrl: 'medium', sharpnessScore: 52, capturedAtMs: 3, smallGray: gray });
    expect(buffer.getSharpest()?.dataUrl).toBe('sharpest');
  });

  it('classifies single large (auto-lock), single distant (guide-closer), multiple items (live exploring), and prioritizes unfound over known items', () => {
    const singleLarge: ScoutCandidate[] = [
      {
        id: 'p1',
        label: 'French church etching',
        plainInstruction: 'Hold steady',
        interestReason: 'Old print',
        box2d: [150, 150, 820, 820], // ~44.9% area
      },
    ];
    expect(classifyCandidateSelection(singleLarge).mode).toBe('auto-lock');

    const distant: ScoutCandidate[] = [
      {
        id: 'p2',
        label: 'Framed painting',
        plainInstruction: 'Walk closer',
        interestReason: 'Old print',
        box2d: [250, 350, 550, 620], // ~8.1% area
      },
    ];
    expect(classifyCandidateSelection(distant).mode).toBe('guide-closer');

    const silverware: ScoutCandidate[] = [
      { id: 's1', label: 'Serving spoon', plainInstruction: '', interestReason: '', box2d: [190, 220, 810, 350] },
      { id: 's2', label: 'Fish fork', plainInstruction: '', interestReason: '', box2d: [210, 460, 820, 540] },
      { id: 's3', label: 'Butter knife', plainInstruction: '', interestReason: '', box2d: [200, 670, 810, 740] },
    ];
    const decision = classifyCandidateSelection(silverware);
    expect(decision.mode).toBe('exploring');
    expect(decision.candidates).toHaveLength(3);

    // An already-captured vase occupying 48% of the left shelf never hijacks auto-lock from an unfound candlestick next to it.
    const mixedShelf: ScoutCandidate[] = [
      {
        id: 'v1',
        label: 'Blue Pottery Vase',
        plainInstruction: '',
        interestReason: '',
        matchedExistingItemId: 'saved_vase_1',
        box2d: [120, 40, 880, 670], // ~47.9% area, already known
      },
      {
        id: 'c1',
        label: 'Brass Candlestick',
        plainInstruction: '',
        interestReason: '',
        box2d: [220, 340, 780, 860], // ~29.1% area, unfound
      },
    ];
    const mixedDecision = classifyCandidateSelection(mixedShelf);
    expect(mixedDecision.mode).toBe('auto-lock');
    expect(mixedDecision.primary?.id).toBe('c1');
    expect(mixedDecision.candidates).toHaveLength(2);
  });

  it('pauses scanning after 90 seconds resting on a table and wakes immediately on camera or gyro motion', () => {
    const detector = new RestingPhoneDetector(90_000, 2.6);
    detector.reset(1000);
    expect(detector.update(0.4, 45_000).isResting).toBe(false);
    const paused = detector.update(0.3, 92_000);
    expect(paused.isResting).toBe(true);
    expect(paused.justPaused).toBe(true);

    // Wakes via gyro/accelerometer delta even when camera frame delta is 0.
    const wokeByGyro = detector.update(0, 95_000, 0.8);
    expect(wokeByGyro.isResting).toBe(false);
    expect(wokeByGyro.justWoke).toBe(true);

    const pausedAgain = detector.update(0.2, 186_000, 0);
    expect(pausedAgain.isResting).toBe(true);
    const wokeByFrame = detector.update(10.0, 189_000, 0);
    expect(wokeByFrame.isResting).toBe(false);
    expect(wokeByFrame.justWoke).toBe(true);
  });

  it('produces identical hashes for identical views and distinct hashes for changed views', () => {
    const a = new Uint8Array(1024).map((_, i) => (i % 32 < 16 ? 20 : 230));
    const b = new Uint8Array(1024).map((_, i) => (Math.floor(i / 32) < 16 ? 20 : 230));
    expect(sceneHashDistance(computeScenePerceptualHash(a), computeScenePerceptualHash(a))).toBe(0);
    expect(sceneHashDistance(computeScenePerceptualHash(a), computeScenePerceptualHash(b))).toBeGreaterThan(10);
  });

  it('keeps tags pinned across foreground head movement, +-3-cell handheld sway, and lamp auto-exposure dimming, while fading on real camera pan', () => {
    const G = 64;
    const drawRoomWithWallFrameAndPerson = (
      personCenterX: number,
      cameraShiftX: number,
      exposureOffset: number = 0
    ): Uint8Array => {
      const clamp = (v: number) => Math.max(0, Math.min(255, v + exposureOffset));
      const img = new Uint8Array(G * G).fill(clamp(182));
      const putRect = (x0: number, y0: number, x1: number, y1: number, lum: number) => {
        const cLum = clamp(lum);
        for (let y = Math.max(0, y0); y < Math.min(G, y1); y++) {
          for (let x = Math.max(0, x0); x < Math.min(G, x1); x++) {
            img[y * G + x] = cLum;
          }
        }
      };

      // Small framed picture / lamp on background wall (around x=10..21, y=10..21)
      putRect(10 - cameraShiftX, 10, 21 - cameraShiftX, 21, 55);
      putRect(12 - cameraShiftX, 12, 19 - cameraShiftX, 19, 232);

      // Foreground person head & shoulders
      putRect(personCenterX - 10 - cameraShiftX, 20, personCenterX + 10 - cameraShiftX, 44, 95);
      putRect(personCenterX - 16 - cameraShiftX, 44, personCenterX + 16 - cameraShiftX, 64, 38);
      return img;
    };

    const anchor = drawRoomWithWallFrameAndPerson(38, 0, 0);

    // 1. Stationary laptop camera, user leans head/shoulders way over to the right -> no pan!
    const headMoved = drawRoomWithWallFrameAndPerson(50, 0, 0);
    expect(didCameraPanFromAnchor(anchor, headMoved, G)).toBe(false);

    // 2. Handheld phone sway (3 cells = ~4.7% reach-to-tap tilt) + bright-lamp auto-exposure dimming (-26) -> no pan!
    const handheldSwayAndDimming = drawRoomWithWallFrameAndPerson(38, 3, -26);
    expect(didCameraPanFromAnchor(anchor, handheldSwayAndDimming, G)).toBe(false);

    // 3. Real camera pan (8 cells = ~12.5% shift across the room) -> panned!
    const pannedRoom = drawRoomWithWallFrameAndPerson(38, 8, 0);
    expect(didCameraPanFromAnchor(anchor, pannedRoom, G)).toBe(true);

    expect(computeBoxIoU([100, 100, 400, 400], [110, 110, 410, 410])).toBeGreaterThan(0.8);
    expect(computeBoxIoU([100, 100, 300, 300], [600, 600, 800, 800])).toBe(0);
  });
});

describe('History score and uniform multi-photo sharpest merge', () => {
  it('computes history scores and preserves unscored or explicit zero sub-scores', () => {
    expect(
      clampScoreBreakdown({
        ageAndAuthenticityScore: 22,
        conversationSparkScore: 34,
        historicalStoryScore: 18,
      }).historyScore
    ).toBe(74);

    expect(clampScoreBreakdown({})).toEqual({
      ageAndAuthenticityScore: 0,
      conversationSparkScore: 0,
      historicalStoryScore: 0,
      historyScore: 0,
    });
    expect(
      clampScoreBreakdown({
        ageAndAuthenticityScore: 0,
        conversationSparkScore: 12,
        historicalStoryScore: 8,
      })
    ).toEqual({
      ageAndAuthenticityScore: 0,
      conversationSparkScore: 12,
      historicalStoryScore: 8,
      historyScore: 20,
    });
    expect(
      clampScoreBreakdown({
        ageAndAuthenticityScore: 0,
        conversationSparkScore: 0,
        historicalStoryScore: 0,
      })
    ).toEqual({
      ageAndAuthenticityScore: 0,
      conversationSparkScore: 0,
      historicalStoryScore: 0,
      historyScore: 0,
    });
  });

  it('drops blurry transition frames while keeping overview hero and sharp detail stamps', () => {
    const blurryDropped = filterSharpPhotoSet([
      { url: 'transition-blur.jpg', sharpness: 40.6 },
      { url: 'sharp-panel.jpg', sharpness: 60.7 },
      { url: 'sharp-detail.jpg', sharpness: 56.2 },
    ]);
    expect(blurryDropped.kept.map((p) => p.url)).toEqual([
      'sharp-panel.jpg',
      'sharp-detail.jpg',
    ]);
    expect(blurryDropped.dropped.map((p) => p.url)).toEqual(['transition-blur.jpg']);

    const sharperStamp = filterSharpPhotoSet([
      { url: 'gravy-boat-front.jpg', sharpness: 48.2, isDetail: false },
      { url: 'gravy-boat-stamp.jpg', sharpness: 54.5, isDetail: true },
    ]);
    expect(sharperStamp.kept.map((p) => p.url)).toEqual([
      'gravy-boat-front.jpg',
      'gravy-boat-stamp.jpg',
    ]);
    expect(sharperStamp.dropped).toEqual([]);

    const softerStamp = filterSharpPhotoSet([
      { url: 'gravy-boat-front.jpg', sharpness: 78.0, isDetail: false },
      { url: 'gravy-boat-stamp.jpg', sharpness: 54.5, isDetail: true },
    ]);
    expect(softerStamp.kept.map((p) => p.url)).toEqual([
      'gravy-boat-front.jpg',
      'gravy-boat-stamp.jpg',
    ]);
    expect(softerStamp.dropped).toEqual([]);
  });

  it('preserves existing photos on merge, promotes sharper overviews, and keeps overview hero over detail stamps', () => {
    const existingHero = { url: 'old-front.jpg', sharpness: 50, isDetail: false };
    const existingAdditional = [
      { url: 'old-back.jpg', sharpness: 46, isDetail: false },
      { url: 'old-stamp.jpg', sharpness: 48, isDetail: true },
    ];
    const promoted = mergeItemPhotos(existingHero, existingAdditional, [
      { url: 'new-sharp-front.jpg', sharpness: 95, isDetail: false },
      { url: 'new-blurry.jpg', sharpness: 30, isDetail: false },
    ]);
    expect(promoted.promotedSharpPhoto).toBe(true);
    expect(promoted.hero?.url).toBe('new-sharp-front.jpg');
    expect(promoted.additional.map((p) => p.url)).toEqual([
      'old-front.jpg',
      'old-back.jpg',
      'old-stamp.jpg',
    ]);
    expect(promoted.droppedIncoming.map((p) => p.url)).toEqual(['new-blurry.jpg']);

    const stampMerged = mergeItemPhotos(
      { url: 'ceramic-front.jpg', sharpness: 42, isDetail: false },
      [],
      [{ url: 'ceramic-stamp.jpg', sharpness: 88, isDetail: true }]
    );
    expect(stampMerged.promotedSharpPhoto).toBe(false);
    expect(stampMerged.hero?.url).toBe('ceramic-front.jpg');
    expect(stampMerged.additional.map((p) => p.url)).toEqual(['ceramic-stamp.jpg']);
    expect(stampMerged.droppedIncoming).toEqual([]);

    // When a blurry initial overview hero (< 45, like the 37.0 stained-glass smear) is later replaced
    // by a crisp overview (60.7), drop the blurry placeholder hero instead of demoting it to photo #2.
    const replacedBlurryHero = mergeItemPhotos(
      { url: 'blurry-first-stained-glass.jpg', sharpness: 37.0, isDetail: false },
      [],
      [{ url: 'crisp-stained-glass.jpg', sharpness: 60.7, isDetail: false }]
    );
    expect(replacedBlurryHero.promotedSharpPhoto).toBe(true);
    expect(replacedBlurryHero.hero?.url).toBe('crisp-stained-glass.jpg');
    expect(replacedBlurryHero.additional).toEqual([]);
    expect(replacedBlurryHero.droppedIncoming.map((p) => p.url)).toEqual([
      'blurry-first-stained-glass.jpg',
    ]);
  });

  it('removes an item from the list and re-ranks remaining items #1, #2', () => {
    const makeRecord = (id: string, title: string, historyScore: number, discoveredAtIso: string): HistoryItem => ({
      id,
      title,
      eraGuess: '1900s',
      visualSummary: 'Summary',
      authenticityStatus: 'Likely Authentic Original',
      historyScore,
      heroPhotoUrl: `${id}.jpg`,
      heroPhotoSharpness: 60,
      additionalPhotos: [],
      historicalStory: 'Story.',
      discoveredByUid: 'u1',
      discoveredByName: 'Grandma Rose',
      discoveredAtIso,
      contributors: [],
      groundingSources: [],
    });

    const ranked = rankHouseItems([
      makeRecord('tr_clock', 'Grandfather Clock', 88, '2026-12-24T10:00:00.000Z'),
      makeRecord('tr_carpet', 'Foot on Carpet', 55, '2026-12-24T11:00:00.000Z'),
      makeRecord('tr_compass', 'Brass Compass', 70, '2026-12-24T12:00:00.000Z'),
    ]);

    const updated = removeItemFromList(ranked, 'tr_carpet');
    expect(updated.map((t) => [t.id, t.houseRank])).toEqual([
      ['tr_clock', 1],
      ['tr_compass', 2],
    ]);

    const updatedMissing = removeItemFromList(updated, 'does_not_exist');
    expect(updatedMissing.map((t) => [t.id, t.houseRank])).toEqual([
      ['tr_clock', 1],
      ['tr_compass', 2],
    ]);
  });

  it('rejects malformed or incomplete Historian JSON instead of saving boilerplate, while preserving 0 sub-scores', () => {
    expect(() =>
      parseHistorianResponse('not json at all', {
        workingTitle: 'Mantel Clock',
        preliminarySummary: 'Wooden clock',
      })
    ).toThrow(/Could not read the historical research response/);

    expect(() =>
      parseHistorianResponse(JSON.stringify({ title: 'Mantel Clock' }), {
        workingTitle: 'Mantel Clock',
        preliminarySummary: 'Wooden clock',
      })
    ).toThrow(/incomplete/);

    const sources = Array.from({ length: 12 }, (_, idx) => ({
      title: `S${idx}`,
      url: `https://example.com/${idx}`,
    }));
    const zeroAge = parseHistorianResponse(
      JSON.stringify({
        title: 'Museum Replica Astrolabe',
        eraGuess: 'Late 20th century replica of 16th-century brass astrolabe',
        visualSummary: 'Engraved brass astrolabe',
        authenticityStatus: 'Reproduction with a Great Story',
        ageAndAuthenticityScore: 0,
        conversationSparkScore: 30,
        historicalStoryScore: 18,
        historicalStory: 'Modeled after 16th-century navigational instruments.',
      }),
      {
        workingTitle: 'Brass Disk',
        preliminarySummary: 'Engraved brass',
        groundingSources: sources,
      }
    );
    expect(zeroAge.ageAndAuthenticityScore).toBe(0);
    expect(zeroAge.historyScore).toBe(48);
    expect(zeroAge.groundingSources).toHaveLength(MAX_GROUNDING_SOURCES);
  });

  it('drops Scout candidates with missing or malformed bounding boxes instead of inventing [220, 220, 780, 780]', () => {
    expect(parseBoundingBox2D(undefined)).toBeNull();
    expect(parseBoundingBox2D([100, 100, 105, 500])).toBeNull();
    expect(parseBoundingBox2D(['bad', 100, 500, 500])).toBeNull();
    expect(parseBoundingBox2D([120, 140, 640, 720])).toEqual([120, 140, 640, 720]);

    const scout = parseScoutResponse(
      JSON.stringify({
        roomSummary: 'Shelf view',
        activeFocusRelation: 'same_item_new_clue',
        focusFeedback: 'Got a clear picture of the Roseville stamp on the base.',
        items: [
          { label: 'Broken box item', box2d: null, closerDirection: 'none' },
          { label: 'Valid clock', box2d: [100, 200, 500, 600], closerDirection: 'dial_or_face' },
        ],
      }),
      new Set()
    );
    expect(scout.items).toHaveLength(1);
    expect(scout.items[0].label).toBe('Valid clock');
    expect(scout.items[0].box2d).toEqual([100, 200, 500, 600]);
    expect(scout.activeFocusRelation).toBe('same_item_new_clue');
    expect(scout.focusFeedback).toBe('Got a clear picture of the Roseville stamp on the base.');
  });

  it('honors AI bestHeroPhotoIndex across a photo cluster and keeps smooth porcelain underside stamps', async () => {
    const parsed = parseHistorianResponse(
      JSON.stringify({
        title: 'Roseville Freesia Vase',
        eraGuess: '1945',
        visualSummary: 'Blue art pottery vase with freesia relief',
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 38,
        conversationSparkScore: 28,
        historicalStoryScore: 18,
        bestHeroPhotoIndex: 1,
        historicalStory: 'Produced by Roseville Pottery in Zanesville, Ohio.',
      }),
      {
        workingTitle: 'Blue Pottery Vase',
        preliminarySummary: 'Blue ceramic vase',
        photoCount: 3,
      }
    );
    expect(parsed.bestHeroPhotoIndex).toBe(1);

    // Even when shot 0 had higher busy-background Laplacian edges (66), AI-chosen shot 1 (50) wins hero,
    // and smooth white porcelain underside stamp (31, isDetail: true) is kept in additionalPhotos.
    const merged = mergeItemPhotos<{
      url: string;
      sharpness: number;
      isDetail?: boolean;
      preferredHero?: boolean;
    }>(
      { url: 'shot0-cluttered-shelf.jpg', sharpness: 66, isDetail: false },
      [],
      [
        { url: 'shot1-clean-portrait.jpg', sharpness: 50, isDetail: false, preferredHero: true },
        { url: 'shot2-smooth-porcelain-stamp.jpg', sharpness: 31, isDetail: true },
      ]
    );
    expect(merged.promotedSharpPhoto).toBe(true);
    expect(merged.hero?.url).toBe('shot1-clean-portrait.jpg');
    expect(merged.additional.map((p) => p.url)).toEqual([
      'shot0-cluttered-shelf.jpg',
      'shot2-smooth-porcelain-stamp.jpg',
    ]);

    // When AI explicitly marks an existing additional photo as preferredHero, a sharper non-preferred new photo must NOT override it.
    const existingAdditionalPreferred = mergeItemPhotos<{
      url: string;
      sharpness: number;
      isDetail?: boolean;
      preferredHero?: boolean;
    }>(
      { url: 'shot0-cluttered.jpg', sharpness: 66, isDetail: false },
      [{ url: 'shot1-clean-portrait.jpg', sharpness: 50, isDetail: false }],
      [
        { url: 'shot1-clean-portrait.jpg', sharpness: 50, isDetail: false, preferredHero: true },
        { url: 'shot2-busy-new.jpg', sharpness: 72, isDetail: false },
      ]
    );
    expect(existingAdditionalPreferred.hero?.url).toBe('shot1-clean-portrait.jpg');
    expect(existingAdditionalPreferred.promotedSharpPhoto).toBe(true);
    expect(existingAdditionalPreferred.additional.map((p) => p.url)).toEqual([
      'shot0-cluttered.jpg',
      'shot2-busy-new.jpg',
    ]);

    // When AI explicitly marks the existing hero as preferredHero, a sharper non-preferred new photo must NOT replace it.
    const existingHeroPreferred = mergeItemPhotos<{
      url: string;
      sharpness: number;
      isDetail?: boolean;
      preferredHero?: boolean;
    }>(
      { url: 'shot0-best-portrait.jpg', sharpness: 55, isDetail: false },
      [],
      [
        { url: 'shot0-best-portrait.jpg', sharpness: 55, isDetail: false, preferredHero: true },
        { url: 'shot2-busy-new.jpg', sharpness: 78, isDetail: false },
      ]
    );
    expect(existingHeroPreferred.hero?.url).toBe('shot0-best-portrait.jpg');
    expect(existingHeroPreferred.promotedSharpPhoto).toBe(false);
    expect(existingHeroPreferred.additional.map((p) => p.url)).toEqual(['shot2-busy-new.jpg']);

    // End-to-end BackgroundResearchQueue cluster flow: starts immediately on shot 1, then re-runs with
    // closer overview + underside stamp and forwards preferredHero on the AI-selected hero photo.
    const savedCalls: Array<{
      matchedExistingItemId: string | null;
      photos: Array<{ dataUrl: string; isDetail?: boolean; preferredHero?: boolean }>;
    }> = [];

    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async ({ photoDataUrls }) => ({
        title: 'Roseville Freesia Vase',
        eraGuess: '1945',
        visualSummary: 'Blue art pottery vase',
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 38,
        conversationSparkScore: 28,
        historicalStoryScore: 18,
        historyScore: 84,
        historicalStory: 'Roseville Pottery history.',
        groundingSources: [],
        bestHeroPhotoIndex: photoDataUrls.length >= 2 ? 1 : 0,
      }),
      saveFn: async ({ matchedExistingItemId, photos }) => {
        savedCalls.push({
          matchedExistingItemId,
          photos: photos.map((p) => ({
            dataUrl: p.dataUrl,
            isDetail: p.isDetail,
            preferredHero: p.preferredHero,
          })),
        });
        const uploadedUrlByDataUrl: Record<string, string> = {};
        for (const p of photos) {
          uploadedUrlByDataUrl[p.dataUrl] = `https://storage.example/${p.dataUrl}`;
        }
        return {
          itemId: 'tr_vase_1',
          title: 'Roseville Freesia Vase',
          historyScore: 84,
          merged: Boolean(matchedExistingItemId),
          skippedDeleted: false,
          uploadedUrlByDataUrl,
        };
      },
    });

    const jobId = queue.enqueue({
      user: { uid: 'u1', displayName: 'Grandma', email: 'g@example.com' },
      house: { houseId: 'h1', nickname: 'Home', role: 'creator', joinedAtIso: '2026-12-25T00:00:00Z' },
      workingTitle: 'Blue Pottery Vase',
      visualSummary: 'Blue ceramic vase',
      preliminarySummary: 'Blue ceramic vase',
      matchedExistingItemId: null,
      initialPhoto: { dataUrl: 'shot0', sharpness: 64, isDetail: false },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0].matchedExistingItemId).toBeNull();

    // User steps closer for a cleaner portrait and flips the vase for the underside stamp.
    queue.attachCloseUpPhoto(jobId, { dataUrl: 'shot1_portrait', sharpness: 54, isDetail: false });
    queue.attachCloseUpPhoto(jobId, { dataUrl: 'shot2_stamp', sharpness: 34, isDetail: true });

    await new Promise((r) => setTimeout(r, 30));
    expect(savedCalls.length).toBeGreaterThanOrEqual(2);
    const finalSave = savedCalls[savedCalls.length - 1];
    expect(finalSave.matchedExistingItemId).toBe('tr_vase_1');
    expect(finalSave.photos.find((p) => p.dataUrl === 'shot1_portrait')?.preferredHero).toBe(true);
    expect(finalSave.photos.find((p) => p.dataUrl === 'shot2_stamp')?.isDetail).toBe(true);
  });

  it('preserves smooth low-texture porcelain into Stage 3, curates via keepPhotoIndices, and replaces superseded single-user draft overviews even when >= 45', async () => {
    const curatedParse = parseHistorianResponse(
      JSON.stringify({
        title: 'Blanc de Chine Porcelain Bowl',
        eraGuess: 'Early 20th century',
        visualSummary: 'Smooth white porcelain bowl',
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 34,
        conversationSparkScore: 24,
        historicalStoryScore: 16,
        bestHeroPhotoIndex: 1,
        keepPhotoIndices: [2, 2, 99, -1], // omitted hero 1 -> must auto-include hero 1!
        historicalStory: 'Smooth white Blanc de Chine glaze.',
      }),
      {
        workingTitle: 'White Porcelain Bowl',
        preliminarySummary: 'White bowl',
        photoCount: 3,
      }
    );
    expect(curatedParse.bestHeroPhotoIndex).toBe(1);
    expect(curatedParse.keepPhotoIndices).toEqual([1, 2]);

    // Intent-based replaceExistingHero drops a superseded single-user draft overview even when its sharpness was >= 45 (e.g. 74.5 -> 84.3).
    const replacedDraftChair = mergeItemPhotos(
      { url: 'chair-draft-74.jpg', sharpness: 74.5, isDetail: false },
      [],
      [{ url: 'chair-closer-84.jpg', sharpness: 84.3, isDetail: false }],
      { replaceExistingHero: true }
    );
    expect(replacedDraftChair.hero?.url).toBe('chair-closer-84.jpg');
    expect(replacedDraftChair.additional).toEqual([]);
    expect(replacedDraftChair.droppedIncoming.map((p) => p.url)).toEqual(['chair-draft-74.jpg']);

    // Smooth porcelain secondary angle (sharpness 33, isDetail: false) is kept when AI-curated alongside a 68 hero.
    const smoothPorcelainSet = filterSharpPhotoSet(
      [
        { url: 'porcelain-side-window.jpg', sharpness: 68, isDetail: false },
        { url: 'porcelain-clean-front.jpg', sharpness: 36, isDetail: false, preferredHero: true },
        { url: 'porcelain-smooth-back.jpg', sharpness: 33, isDetail: false },
      ],
      { aiCurated: true }
    );
    expect(smoothPorcelainSet.kept.map((p) => p.url)).toEqual([
      'porcelain-clean-front.jpg',
      'porcelain-side-window.jpg',
      'porcelain-smooth-back.jpg',
    ]);

    // Queue sends smooth calm-wall portrait (36) into Stage 3 even alongside a busy-shelf shot (78),
    // applies keepPhotoIndices ([1, 2], dropping blurry/cluttered 0), and marks replaceExistingHero.
    const stage3SeenUrls: string[][] = [];
    const savedCalls: Array<{
      photos: string[];
      aiCurated?: boolean;
      replaceExistingHero?: boolean;
    }> = [];
    const porcelainQueue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async ({ photoDataUrls }) => {
        stage3SeenUrls.push(photoDataUrls);
        return {
          title: 'Blanc de Chine Bowl',
          eraGuess: '1920s',
          visualSummary: 'Smooth white porcelain',
          authenticityStatus: 'Likely Authentic Original',
          ageAndAuthenticityScore: 34,
          conversationSparkScore: 24,
          historicalStoryScore: 16,
          historyScore: 74,
          historicalStory: 'Porcelain history.',
          groundingSources: [],
          bestHeroPhotoIndex: photoDataUrls.length >= 3 ? 1 : 0,
          ...(photoDataUrls.length >= 3 ? { keepPhotoIndices: [1, 2] } : {}),
        };
      },
      saveFn: async ({ photos, aiCurated, replaceExistingHero }) => {
        savedCalls.push({
          photos: photos.map((p) => p.dataUrl),
          aiCurated,
          replaceExistingHero,
        });
        const uploadedUrlByDataUrl: Record<string, string> = {};
        for (const p of photos) {
          uploadedUrlByDataUrl[p.dataUrl] = `https://storage.example/${p.dataUrl}`;
        }
        return {
          itemId: 'tr_porcelain_1',
          title: 'Blanc de Chine Bowl',
          historyScore: 74,
          merged: savedCalls.length > 1,
          skippedDeleted: false,
          uploadedUrlByDataUrl,
        };
      },
    });

    const pJobId = porcelainQueue.enqueue({
      user: { uid: 'u1', displayName: 'Grandma', email: 'g@example.com' },
      house: { houseId: 'h1', nickname: 'Home', role: 'creator', joinedAtIso: '2026-12-25T00:00:00Z' },
      workingTitle: 'White Bowl',
      visualSummary: 'White bowl',
      preliminarySummary: 'White bowl',
      matchedExistingItemId: null,
      initialPhoto: { dataUrl: 'shot0_cluttered_78', sharpness: 78, isDetail: false },
    });
    await new Promise((r) => setTimeout(r, 20));

    porcelainQueue.attachCloseUpPhoto(pJobId, {
      dataUrl: 'shot1_smooth_front_36',
      sharpness: 36,
      isDetail: false,
    });
    porcelainQueue.attachCloseUpPhoto(pJobId, {
      dataUrl: 'shot2_smooth_side_33',
      sharpness: 33,
      isDetail: false,
    });
    await new Promise((r) => setTimeout(r, 30));

    // Stage 3 received all 3 photos (smooth 36 and 33 were NOT killed before Stage 3!).
    expect(stage3SeenUrls[stage3SeenUrls.length - 1]).toEqual([
      'shot0_cluttered_78',
      'shot1_smooth_front_36',
      'shot2_smooth_side_33',
    ]);
    const lastSave = savedCalls[savedCalls.length - 1];
    expect(lastSave.photos).toEqual(['shot1_smooth_front_36', 'shot2_smooth_side_33']);
    expect(lastSave.aiCurated).toBe(true);
    expect(lastSave.replaceExistingHero).toBe(true);
  });
});
