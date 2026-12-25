import { describe, expect, it, vi } from 'vitest';
import { BackgroundResearchQueue } from '../services/backgroundResearch';
import { CLOSER_DIRECTIONS, CLOSER_DIRECTION_HINTS } from '../services/aiCascade';
import type {
  HistorianResearchResult,
  HouseMembership,
  TreasureRecord,
  UserProfile,
} from '../types/treasure';

const testUser: UserProfile = {
  uid: 'u1',
  displayName: 'Grandma Rose',
  email: 'rose@example.com',
};

const testHouse: HouseMembership = {
  houseId: 'house_1',
  nickname: 'Rose Cottage',
  role: 'creator',
  joinedAtIso: '2026-12-24T00:00:00.000Z',
};

function makeResearchResult(title: string, score = 84): HistorianResearchResult {
  return {
    title,
    eraGuess: 'Early 1900s',
    visualSummary: `${title} summary`,
    authenticityStatus: 'Likely Authentic Original',
    ageAndAuthenticityScore: 40,
    conversationSparkScore: 28,
    historicalStoryScore: 16,
    coolnessScore: score,
    historicalStory: 'Verifiable historical facts about the maker and construction.',
    groundingSources: [],
  };
}

function makeTreasureRecord(id: string, title: string, photoUrls: string[]): TreasureRecord {
  return {
    id,
    title,
    eraGuess: 'Early 1900s',
    visualSummary: `${title} summary`,
    authenticityStatus: 'Likely Authentic Original',
    coolnessScore: 84,
    heroPhotoUrl: photoUrls[0] ?? 'overview.jpg',
    heroPhotoSharpness: 58,
    additionalPhotos: photoUrls.slice(1).map((url) => ({
      url,
      sharpness: 64,
      takenByName: 'Grandma Rose',
      isDetail: true,
    })),
    historicalStory: 'Verifiable historical facts.',
    discoveredByUid: 'u1',
    discoveredByName: 'Grandma Rose',
    discoveredAtIso: '2026-12-24T12:00:00.000Z',
    contributors: [],
    groundingSources: [],
  };
}

describe('BackgroundResearchQueue and 20-direction close-up enum', () => {
  it('maps every non-none direction code to plain everyday English without price terms', () => {
    expect(CLOSER_DIRECTIONS.length).toBe(20);
    for (const code of CLOSER_DIRECTIONS) {
      if (code === 'none') continue;
      const hint = CLOSER_DIRECTION_HINTS[code];
      expect(hint.length).toBeGreaterThan(20);
      expect(hint.toLowerCase()).not.toMatch(/\$|dollar|price|worth|resale|value/);
    }
  });

  it('supersedes an in-flight single-photo research job when the user leans in for a close-up, saving only once', async () => {
    let list: TreasureRecord[] = [];
    const resolvers: Array<(res: HistorianResearchResult) => void> = [];
    const researchCalls: string[][] = [];

    const researchFn = vi.fn((params: { photoDataUrls: string[]; workingTitle: string }) => {
      researchCalls.push(params.photoDataUrls);
      return new Promise<HistorianResearchResult>((resolve) => {
        resolvers.push(resolve);
      });
    });

    const saveFn = vi.fn(async (params: { photos: Array<{ dataUrl: string }> }) => {
      const saved = makeTreasureRecord(
        'clock_1',
        'Seth Thomas Mantel Clock',
        params.photos.map((p) => p.dataUrl)
      );
      list = [saved];
      return { savedTreasure: saved, updatedList: list, merged: false };
    });

    const onSaved = vi.fn();
    const queue = new BackgroundResearchQueue({
      maxConcurrency: 2,
      getLatestTreasures: () => list,
      getCoordsFn: async () => ({ lat: 37.4, lng: -122.1 }),
      researchFn,
      saveFn,
      onTreasureSaved: onSaved,
    });

    const jobId = queue.enqueue({
      user: testUser,
      house: testHouse,
      workingTitle: 'Mantel Clock',
      visualSummary: 'Carved oak mantel clock',
      preliminarySummary: 'Carved oak mantel clock',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: 'data:image/jpeg;base64,overview', sharpness: 56, isDetail: false },
    });

    expect(queue.isInFlightJobId(jobId)).toBe(true);
    expect(queue.getInFlightCatalog()).toEqual([
      { id: jobId, title: 'Mantel Clock', visualSummary: 'Carved oak mantel clock' },
    ]);
    expect(researchCalls).toEqual([['data:image/jpeg;base64,overview']]);

    // User leans in 3s later while revision 1 is still running in Neon!
    const attached = queue.attachCloseUpPhoto(jobId, {
      dataUrl: 'data:image/jpeg;base64,dial_closeup',
      sharpness: 68,
      isDetail: true,
    });
    expect(attached).toBe(true);
    expect(researchCalls).toHaveLength(2);
    expect(researchCalls[1]).toEqual([
      'data:image/jpeg;base64,overview',
      'data:image/jpeg;base64,dial_closeup',
    ]);

    // Revision 1 finishes first -> MUST NOT save incomplete 1-photo result!
    resolvers[0](makeResearchResult('Mantel Clock (1 photo)', 70));
    await Promise.resolve();
    await Promise.resolve();
    expect(saveFn).not.toHaveBeenCalled();

    // Revision 2 finishes with both overview + close-up -> saves ONCE!
    resolvers[1](makeResearchResult('Seth Thomas Mantel Clock', 88));
    await vi.waitFor(() => {
      expect(saveFn).toHaveBeenCalledTimes(1);
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(list).toHaveLength(1);
    expect(list[0].additionalPhotos).toHaveLength(1);
  });

  it('merges into the existing savedTreasureId if a close-up is attached after initial research already finished', async () => {
    let list: TreasureRecord[] = [];
    const saveFn = vi.fn(
      async (params: {
        matchedExistingTreasureId: string | null;
        photos: Array<{ dataUrl: string }>;
      }) => {
        const id = params.matchedExistingTreasureId ?? 'stein_saved_1';
        const saved = makeTreasureRecord(
          id,
          'Bavarian Stein',
          params.photos.map((p) => p.dataUrl)
        );
        list = [saved];
        return {
          savedTreasure: saved,
          updatedList: list,
          merged: Boolean(params.matchedExistingTreasureId),
        };
      }
    );

    const queue = new BackgroundResearchQueue({
      getLatestTreasures: () => list,
      getCoordsFn: async () => ({ lat: 37.4, lng: -122.1 }),
      researchFn: async () => makeResearchResult('Bavarian Stein', 82),
      saveFn,
    });

    const jobId = queue.enqueue({
      user: testUser,
      house: testHouse,
      workingTitle: 'Ceramic Stein',
      visualSummary: 'Stoneware stein with pewter lid',
      preliminarySummary: 'Stoneware stein with pewter lid',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: 'data:image/jpeg;base64,stein_front', sharpness: 54, isDetail: false },
    });

    await vi.waitFor(() => {
      expect(saveFn).toHaveBeenCalledTimes(1);
    });
    expect(saveFn.mock.calls[0][0].matchedExistingTreasureId).toBeNull();

    // Now attach bottom stamp close-up after initial save finished -> must merge into 'stein_saved_1'!
    queue.attachCloseUpPhoto(jobId, {
      dataUrl: 'data:image/jpeg;base64,stein_bottom_stamp',
      sharpness: 61,
      isDetail: true,
    });

    await vi.waitFor(() => {
      expect(saveFn).toHaveBeenCalledTimes(2);
    });
    expect(saveFn.mock.calls[1][0].matchedExistingTreasureId).toBe('stein_saved_1');
  });

  it('evicts forgotten treasures from in-flight catalog and prevents stale saves', async () => {
    let list: TreasureRecord[] = [];
    let resolveResearch!: (res: HistorianResearchResult) => void;

    const saveFn = vi.fn(async () => {
      const saved = makeTreasureRecord('carpet_1', 'Carpet', ['carpet.jpg']);
      list = [saved];
      return { savedTreasure: saved, updatedList: list, merged: false };
    });

    const queue = new BackgroundResearchQueue({
      getLatestTreasures: () => list,
      getCoordsFn: async () => ({ lat: 37.4, lng: -122.1 }),
      researchFn: () =>
        new Promise<HistorianResearchResult>((resolve) => {
          resolveResearch = resolve;
        }),
      saveFn,
    });

    const jobId = queue.enqueue({
      user: testUser,
      house: testHouse,
      workingTitle: 'Carpet Rug',
      visualSummary: 'Wall-to-wall carpet',
      preliminarySummary: 'Wall-to-wall carpet',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: 'data:image/jpeg;base64,carpet', sharpness: 40, isDetail: false },
    });

    expect(queue.getInFlightCatalog()).toHaveLength(1);

    queue.forgetTreasure(jobId);
    expect(queue.getInFlightCatalog()).toHaveLength(0);

    resolveResearch(makeResearchResult('Wall-to-Wall Carpet', 12));
    await Promise.resolve();
    await Promise.resolve();
    expect(saveFn).not.toHaveBeenCalled();

    // Also evicts a completed job matched by savedTreasureId.
    const savedQueue = new BackgroundResearchQueue({
      getLatestTreasures: () => list,
      getCoordsFn: async () => ({ lat: 37.4, lng: -122.1 }),
      researchFn: async () => makeResearchResult('Carpet Mistake', 15),
      saveFn,
    });

    savedQueue.enqueue({
      user: testUser,
      house: testHouse,
      workingTitle: 'Carpet Mistake',
      visualSummary: 'Carpet under shoes',
      preliminarySummary: 'Carpet under shoes',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: 'data:image/jpeg;base64,carpet2', sharpness: 42, isDetail: false },
    });

    await vi.waitFor(() => {
      expect(saveFn).toHaveBeenCalledTimes(1);
    });
    expect(savedQueue.getInFlightCatalog()).toHaveLength(1);

    savedQueue.forgetTreasure('carpet_1');
    expect(savedQueue.getInFlightCatalog()).toHaveLength(0);
  });

  it('skips Stage 3 research and quota checks completely for photoOnly updates', async () => {
    const researchFn = vi.fn(async () => makeResearchResult('Unused', 80));
    const checkQuotaFn = vi.fn(async () => {});
    const saveFn = vi.fn(async (params: { photoOnly?: boolean; matchedExistingTreasureId: string | null }) => {
      const saved = makeTreasureRecord(params.matchedExistingTreasureId ?? 'x', 'Clock', ['new_sharp.jpg']);
      return { savedTreasure: saved, updatedList: [saved], merged: true };
    });

    const queue = new BackgroundResearchQueue({
      getLatestTreasures: () => [],
      getCoordsFn: async () => ({ lat: 37.4, lng: -122.1 }),
      checkQuotaFn,
      researchFn,
      saveFn,
    });

    queue.enqueue({
      user: testUser,
      house: testHouse,
      workingTitle: 'Mantel Clock',
      visualSummary: 'Carved oak clock',
      preliminarySummary: 'Carved oak clock',
      matchedExistingTreasureId: 'clock_existing',
      initialPhoto: { dataUrl: 'data:image/jpeg;base64,sharper_overview', sharpness: 75, isDetail: false },
      photoOnly: true,
    });

    await vi.waitFor(() => {
      expect(saveFn).toHaveBeenCalledTimes(1);
    });
    expect(researchFn).not.toHaveBeenCalled();
    expect(checkQuotaFn).not.toHaveBeenCalled();
    expect(saveFn.mock.calls[0][0].photoOnly).toBe(true);
    expect(saveFn.mock.calls[0][0].matchedExistingTreasureId).toBe('clock_existing');
  });

  it('waits during closerWaitMs so a lean-in close-up runs Stage 3 once, and flushes immediately on pan-away', async () => {
    vi.useFakeTimers();
    try {
      const researchCalls: string[][] = [];
      const researchFn = vi.fn(async (params: { photoDataUrls: string[] }) => {
        researchCalls.push(params.photoDataUrls);
        return makeResearchResult('Antique Vase', 86);
      });
      const saveFn = vi.fn(async (params: { photos: Array<{ dataUrl: string }> }) => {
        const saved = makeTreasureRecord('vase_1', 'Antique Vase', params.photos.map((p) => p.dataUrl));
        return { savedTreasure: saved, updatedList: [saved], merged: false };
      });

      const queue = new BackgroundResearchQueue({
        closerWaitMs: 4_500,
        getLatestTreasures: () => [],
        getCoordsFn: async () => ({ lat: 37.4, lng: -122.1 }),
        researchFn,
        saveFn,
      });

      const jobId = queue.enqueue({
        user: testUser,
        house: testHouse,
        workingTitle: 'Antique Vase',
        visualSummary: 'Porcelain vase',
        preliminarySummary: 'Porcelain vase',
        matchedExistingTreasureId: null,
        initialPhoto: { dataUrl: 'data:image/jpeg;base64,vase_front', sharpness: 58, isDetail: false },
        needsCloserLook: true,
      });

      expect(researchFn).not.toHaveBeenCalled();

      queue.attachCloseUpPhoto(jobId, {
        dataUrl: 'data:image/jpeg;base64,vase_mark',
        sharpness: 64,
        isDetail: true,
      });

      await vi.waitFor(() => {
        expect(saveFn).toHaveBeenCalledTimes(1);
      });
      expect(researchCalls).toEqual([
        ['data:image/jpeg;base64,vase_front', 'data:image/jpeg;base64,vase_mark'],
      ]);

      // Second job: flushPendingJob starts research immediately without waiting 4.5s.
      const job2 = queue.enqueue({
        user: testUser,
        house: testHouse,
        workingTitle: 'Pocket Watch',
        visualSummary: 'Brass watch',
        preliminarySummary: 'Brass watch',
        matchedExistingTreasureId: null,
        initialPhoto: { dataUrl: 'data:image/jpeg;base64,watch_front', sharpness: 60, isDetail: false },
        needsCloserLook: true,
      });
      expect(researchFn).toHaveBeenCalledTimes(1);
      queue.flushPendingJob(job2);
      await vi.waitFor(() => {
        expect(researchFn).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses uploadedUrl across revisions so already-uploaded photos are not re-uploaded', async () => {
    const saveCalls: Array<Array<{ dataUrl: string; uploadedUrl?: string }>> = [];
    const saveFn = vi.fn(
      async (params: {
        matchedExistingTreasureId: string | null;
        photos: Array<{ dataUrl: string; uploadedUrl?: string }>;
      }) => {
        saveCalls.push(params.photos.map((p) => ({ dataUrl: p.dataUrl, uploadedUrl: p.uploadedUrl })));
        const saved = makeTreasureRecord(params.matchedExistingTreasureId ?? 'lamp_1', 'Tiffany Lamp', [
          'https://firebasestorage.googleapis.com/v0/b/x/o/lamp_front.jpg',
        ]);
        return {
          savedTreasure: saved,
          updatedList: [saved],
          merged: Boolean(params.matchedExistingTreasureId),
          uploadedUrlByDataUrl: {
            'data:image/jpeg;base64,lamp_front':
              'https://firebasestorage.googleapis.com/v0/b/x/o/lamp_front.jpg',
          },
        };
      }
    );

    const queue = new BackgroundResearchQueue({
      getLatestTreasures: () => [],
      getCoordsFn: async () => ({ lat: 37.4, lng: -122.1 }),
      researchFn: async () => makeResearchResult('Tiffany Lamp', 90),
      saveFn,
    });

    const jobId = queue.enqueue({
      user: testUser,
      house: testHouse,
      workingTitle: 'Stained Glass Lamp',
      visualSummary: 'Leaded glass lamp',
      preliminarySummary: 'Leaded glass lamp',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: 'data:image/jpeg;base64,lamp_front', sharpness: 62, isDetail: false },
    });

    await vi.waitFor(() => {
      expect(saveFn).toHaveBeenCalledTimes(1);
    });

    queue.attachCloseUpPhoto(jobId, {
      dataUrl: 'data:image/jpeg;base64,lamp_stamp',
      sharpness: 65,
      isDetail: true,
    });

    await vi.waitFor(() => {
      expect(saveFn).toHaveBeenCalledTimes(2);
    });

    const frontPhotoOnSecondSave = saveCalls[1].find(
      (p) => p.dataUrl === 'data:image/jpeg;base64,lamp_front'
    );
    const stampPhotoOnSecondSave = saveCalls[1].find(
      (p) => p.dataUrl === 'data:image/jpeg;base64,lamp_stamp'
    );
    expect(frontPhotoOnSecondSave?.uploadedUrl).toBe(
      'https://firebasestorage.googleapis.com/v0/b/x/o/lamp_front.jpg'
    );
    expect(stampPhotoOnSecondSave?.uploadedUrl).toBeUndefined();
  });

  it('aborts before calling researchFn when checkQuotaFn rejects', async () => {
    const researchFn = vi.fn(async () => makeResearchResult('Blocked', 50));
    const saveFn = vi.fn();
    const onJobError = vi.fn();

    const queue = new BackgroundResearchQueue({
      getLatestTreasures: () => [],
      getCoordsFn: async () => ({ lat: 37.4, lng: -122.1 }),
      checkQuotaFn: async () => {
        throw new Error('Daily limit reached');
      },
      researchFn,
      saveFn,
      onJobError,
    });

    queue.enqueue({
      user: testUser,
      house: testHouse,
      workingTitle: 'Silver Pitcher',
      visualSummary: 'Silver pitcher',
      preliminarySummary: 'Silver pitcher',
      matchedExistingTreasureId: null,
      initialPhoto: { dataUrl: 'data:image/jpeg;base64,pitcher', sharpness: 58, isDetail: false },
    });

    await vi.waitFor(() => {
      expect(onJobError).toHaveBeenCalledTimes(1);
    });
    expect(researchFn).not.toHaveBeenCalled();
    expect(saveFn).not.toHaveBeenCalled();
  });
});
