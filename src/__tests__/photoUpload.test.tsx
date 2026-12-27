import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadPhotosDialog } from '../components/UploadPhotosDialog';
import { parsePhotoBucketsResponse } from '../services/aiCascade';
import { BackgroundResearchQueue } from '../services/backgroundResearch';
import { filterSharpPhotoSet, mergeTreasurePhotos } from '../services/treasureMerge';

describe('Photo upload bucketing, hero selection, and multi-item research', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModalPolyfill(this: HTMLDialogElement) {
        this.setAttribute('open', '');
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function closePolyfill(this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
      };
    }

    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:mock-raw-photo');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('parses AI photo buckets, deduplicates indices, picks non-detail heroes, and creates fallback buckets for omitted photos', () => {
    const knownIds = new Set(['tr_clock_1']);
    const buckets = parsePhotoBucketsResponse(
      JSON.stringify({
        groups: [
          {
            workingTitle: 'Silver Teapot',
            visualSummary: 'Victorian repousse teapot',
            matchedExistingTreasureId: 'unknown_id',
            photoIndices: [0, 1, 2],
            detailPhotoIndices: [1],
            heroPhotoIndex: 1, // Model mistakenly pointed hero at detail shot 1 -> should pick non-detail 0
          },
          {
            workingTitle: 'Carved Mantel Clock',
            visualSummary: 'Oak mantel clock',
            matchedExistingTreasureId: 'tr_clock_1',
            photoIndices: [2, 3], // Index 2 duplicated -> deduplicated to [3]
            detailPhotoIndices: [],
            heroPhotoIndex: 3,
          },
          // Note: Photo 4 omitted by model -> must become its own single-photo fallback bucket!
        ],
      }),
      5,
      knownIds
    );

    expect(buckets).toHaveLength(3);
    expect(buckets[0]).toEqual({
      workingTitle: 'Silver Teapot',
      visualSummary: 'Victorian repousse teapot',
      matchedExistingTreasureId: null,
      photoIndices: [0, 1, 2],
      detailPhotoIndices: [1],
      heroPhotoIndex: 0,
    });
    expect(buckets[1]).toEqual({
      workingTitle: 'Carved Mantel Clock',
      visualSummary: 'Oak mantel clock',
      matchedExistingTreasureId: 'tr_clock_1',
      photoIndices: [3],
      detailPhotoIndices: [],
      heroPhotoIndex: 3,
    });
    expect(buckets[2]).toEqual({
      workingTitle: 'Family Keepsake',
      visualSummary: 'Uploaded family photo',
      matchedExistingTreasureId: null,
      photoIndices: [4],
      detailPhotoIndices: [],
      heroPhotoIndex: 4,
    });
  });

  it('preserves smooth-surface additional angles when keepAllUploaded is true while capping at 1 hero + 5 additional', () => {
    const photos = [
      { url: 'p0-busy-side.jpg', sharpness: 84, isDetail: false },
      { url: 'p1-clean-front.jpg', sharpness: 34, isDetail: false, preferredHero: true },
      { url: 'p2-smooth-back.jpg', sharpness: 30, isDetail: false },
      { url: 'p3-stamp.jpg', sharpness: 22, isDetail: true },
    ];

    const keptUpload = filterSharpPhotoSet(photos, { keepAllUploaded: true });
    expect(keptUpload.kept[0].url).toBe('p1-clean-front.jpg');
    expect(keptUpload.kept).toHaveLength(4);
    expect(keptUpload.dropped).toHaveLength(0);

    const eightPhotos = Array.from({ length: 8 }, (_, idx) => ({
      url: `angle_${idx}.jpg`,
      sharpness: 90 - idx * 5,
      isDetail: false,
    }));
    const cappedUpload = filterSharpPhotoSet(eightPhotos, { keepAllUploaded: true });
    expect(cappedUpload.kept).toHaveLength(6);
    expect(cappedUpload.dropped).toHaveLength(2);

    const mergedUpload = mergeTreasurePhotos(
      { url: 'existing-hero.jpg', sharpness: 80, isDetail: false },
      [],
      [{ url: 'uploaded-smooth-angle.jpg', sharpness: 31, isDetail: false }],
      { keepAllUploaded: true }
    );
    expect(mergedUpload.additional.map((p) => p.url)).toEqual(['uploaded-smooth-angle.jpg']);
    expect(mergedUpload.droppedIncoming).toEqual([]);
  });

  it('blocks > 20 photos before preparing images or calling AI', async () => {
    const preparePhotoFn = vi.fn();
    const bucketPhotosFn = vi.fn();
    const queue = new BackgroundResearchQueue({});
    const twentyOneFiles = Array.from(
      { length: 21 },
      (_, i) => new File(['x'], `IMG_${4000 + i}.JPG`, { type: 'image/jpeg' })
    );

    await act(async () => {
      root.render(
        <UploadPhotosDialog
          open={true}
          files={twentyOneFiles}
          batchKey={1}
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: "Grandma Rose's House",
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          existingTreasures={[]}
          researchQueue={queue}
          onPickDifferentPhotos={() => {}}
          onViewLeaderboard={() => {}}
          onClose={() => {}}
          deps={{ preparePhotoFn, bucketPhotosFn }}
        />
      );
    });

    expect(container.textContent).toContain('Too Many Photos Selected');
    expect(container.textContent).toContain('You chose 21 photos');
    expect(preparePhotoFn).not.toHaveBeenCalled();
    expect(bucketPhotosFn).not.toHaveBeenCalled();
  });

  it('prepares uploaded photos immediately, buckets multiple angles per item, chooses hero shots, and researches each item', async () => {
    const files = [
      new File(['a'], 'IMG_4011.JPG', { type: 'image/jpeg' }),
      new File(['b'], 'IMG_4012.JPG', { type: 'image/jpeg' }),
      new File(['c'], 'IMG_4015.JPG', { type: 'image/jpeg' }),
      new File(['d'], 'IMG_4016.JPG', { type: 'image/jpeg' }),
    ];

    const preparePhotoFn = vi.fn(async (file: File, index: number) => ({
      index,
      fileName: file.name,
      fullDataUrl: `data:image/jpeg;base64,full_${index}`,
      previewDataUrl: `data:image/jpeg;base64,prev_${index}`,
      sharpness: 60 + index,
    }));

    const bucketPhotosFn = vi.fn(async () => [
      {
        workingTitle: 'Silver Teapot',
        visualSummary: 'Repousse silver teapot',
        matchedExistingTreasureId: null,
        photoIndices: [0, 1],
        detailPhotoIndices: [1],
        heroPhotoIndex: 0,
      },
      {
        workingTitle: 'Slag Glass Lamp',
        visualSummary: 'Table lamp with glass panels',
        matchedExistingTreasureId: null,
        photoIndices: [2, 3],
        detailPhotoIndices: [],
        heroPhotoIndex: 3,
      },
    ]);

    const getCoordsSpy = vi.fn(async () => {
      throw new Error('Live browser GPS should not be called for photo uploads');
    });
    const savedPayloads: Array<{
      fromPhotoUpload?: boolean;
      coords: unknown;
      title: string;
      photos: Array<{ dataUrl: string; isDetail?: boolean; preferredHero?: boolean }>;
    }> = [];

    const queue = new BackgroundResearchQueue({
      maxConcurrency: 2,
      getCoordsFn: getCoordsSpy,
      researchFn: async ({ workingTitle, photoDataUrls }) => ({
        title: `Researched ${workingTitle}`,
        eraGuess: '1910s',
        visualSummary: workingTitle,
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 35,
        conversationSparkScore: 25,
        historicalStoryScore: 16,
        coolnessScore: 76,
        historicalStory: 'Historical facts.',
        groundingSources: [],
        bestHeroPhotoIndex: photoDataUrls.length > 1 ? 0 : 0,
      }),
      saveFn: async ({ coords, research, photos, fromPhotoUpload }) => {
        savedPayloads.push({
          fromPhotoUpload,
          coords,
          title: research.title,
          photos: photos.map((p) => ({
            dataUrl: p.dataUrl,
            isDetail: p.isDetail,
            preferredHero: p.preferredHero,
          })),
        });
        return {
          treasureId: `tr_${research.title}`,
          title: research.title,
          coolnessScore: research.coolnessScore,
          merged: false,
          skippedDeleted: false,
          uploadedUrlByDataUrl: {},
        };
      },
    });

    await act(async () => {
      root.render(
        <UploadPhotosDialog
          open={true}
          files={files}
          batchKey={1}
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: "Grandma Rose's House",
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          existingTreasures={[]}
          researchQueue={queue}
          onPickDifferentPhotos={() => {}}
          onViewLeaderboard={() => {}}
          onClose={() => {}}
          deps={{
            preparePhotoFn,
            bucketPhotosFn,
          }}
        />
      );
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(preparePhotoFn).toHaveBeenCalledTimes(4);
    expect(bucketPhotosFn).toHaveBeenCalledTimes(1);
    expect(getCoordsSpy).not.toHaveBeenCalled();
    expect(savedPayloads).toHaveLength(2);
    expect(savedPayloads[0].fromPhotoUpload).toBe(true);
    expect(savedPayloads[0].coords).toBeNull();
    expect(savedPayloads[0].photos).toHaveLength(2);
    expect(savedPayloads[0].photos[0].preferredHero).toBe(true);
    expect(savedPayloads[0].photos[1].isDetail).toBe(true);
    expect(container.textContent).toContain("Saved 2 Items to Grandma Rose's House");
    expect(container.textContent).toContain('Researched Silver Teapot');
    expect(container.textContent).toContain('Researched Slag Glass Lamp');
    expect(container.textContent).not.toContain(
      'Please keep your phone open on this page until saving finishes.'
    );
  });

  it('holds a screen wake lock and shows the keep-open notice while researching, then releases both when saving finishes', async () => {
    const releaseMock = vi.fn(async () => {});
    const requestWakeLockMock = vi.fn(async () => ({
      released: false,
      type: 'screen' as const,
      release: releaseMock,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
      onrelease: null,
    }));

    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: { request: requestWakeLockMock },
    });

    let finishResearch!: () => void;
    const researchGate = new Promise<void>((resolve) => {
      finishResearch = resolve;
    });

    try {
      const files = [new File(['a'], 'IMG_6001.JPG', { type: 'image/jpeg' })];
      const queue = new BackgroundResearchQueue({
        researchFn: async ({ workingTitle }) => {
          await researchGate;
          return {
            title: workingTitle,
            eraGuess: '1920s',
            visualSummary: workingTitle,
            authenticityStatus: 'Likely Authentic Original',
            ageAndAuthenticityScore: 36,
            conversationSparkScore: 24,
            historicalStoryScore: 15,
            coolnessScore: 75,
            historicalStory: 'Story.',
            groundingSources: [],
          };
        },
        saveFn: async ({ research }) => ({
          treasureId: 'tr_cradle_1',
          title: research.title,
          coolnessScore: research.coolnessScore,
          merged: false,
          skippedDeleted: false,
          uploadedUrlByDataUrl: {},
        }),
      });

      await act(async () => {
        root.render(
          <UploadPhotosDialog
            open={true}
            files={files}
            batchKey={1}
            user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
            house={{
              houseId: 'h1',
              nickname: "Grandma Rose's House",
              role: 'creator',
              joinedAtIso: '2026-12-25T00:00:00Z',
            }}
            existingTreasures={[]}
            researchQueue={queue}
            onPickDifferentPhotos={() => {}}
            onViewLeaderboard={() => {}}
            onClose={() => {}}
            deps={{
              preparePhotoFn: async (file, index) => ({
                index,
                fileName: file.name,
                fullDataUrl: 'data:image/jpeg;base64,full_0',
                previewDataUrl: 'data:image/jpeg;base64,prev_0',
                sharpness: 74,
              }),
              bucketPhotosFn: async () => [
                {
                  workingTitle: 'Wooden Rocking Cradle',
                  visualSummary: 'Carved wooden cradle',
                  matchedExistingTreasureId: null,
                  photoIndices: [0],
                  detailPhotoIndices: [],
                  heroPhotoIndex: 0,
                },
              ],
            }}
          />
        );
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(requestWakeLockMock).toHaveBeenCalledWith('screen');
      expect(container.textContent).toContain('Researching 1 Item (0 of 1)...');
      expect(container.textContent).toContain(
        'Please keep your phone open on this page until saving finishes.'
      );

      await act(async () => {
        finishResearch();
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(container.textContent).toContain("Saved 1 Item to Grandma Rose's House");
      expect(container.textContent).not.toContain(
        'Please keep your phone open on this page until saving finishes.'
      );
      expect(releaseMock).toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator, 'wakeLock');
    }
  });
});
