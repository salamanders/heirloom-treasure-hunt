import { describe, expect, it } from 'vitest';
import {
  RestingPhoneDetector,
  RollingSharpFrameBuffer,
  classifyCandidateSelection,
  computeLaplacianSharpness,
  computeScenePerceptualHash,
  sceneHashDistance,
} from '../vision/frameAnalyzer';
import {
  MAX_GROUNDING_SOURCES,
  clampScoreBreakdown,
  filterSharpPhotoSet,
  mergeTreasurePhotos,
  rankHouseTreasures,
  removeTreasureFromList,
} from '../services/treasureMerge';
import {
  parseBoundingBox2D,
  parseHistorianResponse,
  parseScoutResponse,
} from '../services/aiCascade';
import type { ScoutCandidate, TreasureRecord } from '../types/treasure';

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

  it('classifies single large (auto-lock), single distant (guide-closer), and multiple items (crop-picker)', () => {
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
    expect(decision.mode).toBe('crop-picker');
    expect(decision.candidates).toHaveLength(3);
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
});

describe('Coolness score and uniform multi-photo sharpest merge', () => {
  it('computes Coolness Scores and preserves unscored or explicit zero sub-scores', () => {
    expect(
      clampScoreBreakdown({
        ageAndAuthenticityScore: 22,
        conversationSparkScore: 34,
        historicalStoryScore: 18,
      }).coolnessScore
    ).toBe(74);

    expect(clampScoreBreakdown({})).toEqual({
      ageAndAuthenticityScore: 0,
      conversationSparkScore: 0,
      historicalStoryScore: 0,
      coolnessScore: 0,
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
      coolnessScore: 20,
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
      coolnessScore: 0,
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
    const promoted = mergeTreasurePhotos(existingHero, existingAdditional, [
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

    const stampMerged = mergeTreasurePhotos(
      { url: 'ceramic-front.jpg', sharpness: 42, isDetail: false },
      [],
      [{ url: 'ceramic-stamp.jpg', sharpness: 88, isDetail: true }]
    );
    expect(stampMerged.promotedSharpPhoto).toBe(false);
    expect(stampMerged.hero?.url).toBe('ceramic-front.jpg');
    expect(stampMerged.additional.map((p) => p.url)).toEqual(['ceramic-stamp.jpg']);
    expect(stampMerged.droppedIncoming).toEqual([]);
  });

  it('removes a treasure from the list and re-ranks remaining items #1, #2', () => {
    const makeRecord = (id: string, title: string, coolnessScore: number, discoveredAtIso: string): TreasureRecord => ({
      id,
      title,
      eraGuess: '1900s',
      visualSummary: 'Summary',
      authenticityStatus: 'Likely Authentic Original',
      coolnessScore,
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

    const ranked = rankHouseTreasures([
      makeRecord('tr_clock', 'Grandfather Clock', 88, '2026-12-24T10:00:00.000Z'),
      makeRecord('tr_carpet', 'Foot on Carpet', 55, '2026-12-24T11:00:00.000Z'),
      makeRecord('tr_compass', 'Brass Compass', 70, '2026-12-24T12:00:00.000Z'),
    ]);

    const updated = removeTreasureFromList(ranked, 'tr_carpet');
    expect(updated.map((t) => [t.id, t.houseRank])).toEqual([
      ['tr_clock', 1],
      ['tr_compass', 2],
    ]);

    const updatedMissing = removeTreasureFromList(updated, 'does_not_exist');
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
    expect(zeroAge.coolnessScore).toBe(48);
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
  });
});
