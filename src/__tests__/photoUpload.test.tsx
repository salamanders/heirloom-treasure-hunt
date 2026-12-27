import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadPhotosDialog } from '../components/UploadPhotosDialog';
import { parsePhotoBucketsResponse } from '../services/aiCascade';
import { BackgroundResearchQueue } from '../services/backgroundResearch';
import { extractUploadedPhotosGps, formatPhotoDistancePlain } from '../services/photoUploadProcessor';
import { filterSharpPhotoSet, mergeTreasurePhotos } from '../services/treasureMerge';

describe('Photo upload bucketing, hero selection, and pre-AI GPS warning', () => {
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
    expect(formatPhotoDistancePlain(6437)).toBe('4 miles from house');
    expect(formatPhotoDistancePlain(320)).toBe('320 meters from house');
  });

  it('blocks > 20 photos before running location check or AI', async () => {
    const extractGpsFn = vi.fn();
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
          deps={{ extractGpsFn, bucketPhotosFn }}
        />
      );
    });

    expect(container.textContent).toContain('Too Many Photos Selected');
    expect(container.textContent).toContain('You chose 21 photos');
    expect(extractGpsFn).not.toHaveBeenCalled();
    expect(bucketPhotosFn).not.toHaveBeenCalled();
  });

  it('warns on mismatched/missing EXIF GPS BEFORE any AI call (showing raw Photo # & filename only), then buckets and researches when confirmed', async () => {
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
            extractGpsFn: async () => [
              { id: 'photo_0', lat: 37.7749, lng: -122.4194 },
              { id: 'photo_1', lat: 37.7749, lng: -122.4194 },
              { id: 'photo_2', lat: null, lng: null },
              { id: 'photo_3', lat: 37.83, lng: -122.4194 },
            ],
            checkLocationsFn: async () => ({
              maxRadiusMeters: 150,
              allMatched: false,
              results: [
                { id: 'photo_0', status: 'matched', matchesHouse: true, distanceMeters: 10 },
                { id: 'photo_1', status: 'matched', matchesHouse: true, distanceMeters: 12 },
                { id: 'photo_2', status: 'missing_gps', matchesHouse: false },
                { id: 'photo_3', status: 'outside_house', matchesHouse: false, distanceMeters: 6437 },
              ],
            }),
            preparePhotoFn,
            bucketPhotosFn,
          }}
        />
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    // Paused on location warning BEFORE any image decode or AI call!
    expect(preparePhotoFn).not.toHaveBeenCalled();
    expect(bucketPhotosFn).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Check Photo Location');
    expect(container.textContent).toContain("1 of 4 photos taken more than 150 meters from Grandma Rose's House.");
    expect(container.textContent).toContain('1 of 4 photos missing a saved location.');
    expect(container.textContent).toContain('Photo 3 (IMG_4015.JPG)');
    expect(container.textContent).toContain('No saved location');
    expect(container.textContent).toContain('Photo 4 (IMG_4016.JPG)');
    expect(container.textContent).toContain('4 miles from house');
    // Must NOT contain AI item names before upload is confirmed!
    expect(container.textContent).not.toContain('Silver Teapot');
    expect(container.textContent).not.toContain('Slag Glass Lamp');

    const uploadAnywayBtn = container.querySelector('#btn-upload-anyway') as HTMLButtonElement;
    expect(uploadAnywayBtn).toBeTruthy();

    await act(async () => {
      uploadAnywayBtn.click();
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
  });

  it('skips the location warning when all photo GPS metadata match the house', async () => {
    const files = [new File(['a'], 'IMG_5001.JPG', { type: 'image/jpeg' })];
    const bucketPhotosFn = vi.fn(async () => [
      {
        workingTitle: 'Brass Pocket Compass',
        visualSummary: 'Engraved brass compass',
        matchedExistingTreasureId: null,
        photoIndices: [0],
        detailPhotoIndices: [],
        heroPhotoIndex: 0,
      },
    ]);

    const queue = new BackgroundResearchQueue({
      researchFn: async ({ workingTitle }) => ({
        title: workingTitle,
        eraGuess: '1900s',
        visualSummary: workingTitle,
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 36,
        conversationSparkScore: 24,
        historicalStoryScore: 15,
        coolnessScore: 75,
        historicalStory: 'Story.',
        groundingSources: [],
      }),
      saveFn: async ({ research }) => ({
        treasureId: 'tr_compass_1',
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
            extractGpsFn: async () => [{ id: 'photo_0', lat: 37.7749, lng: -122.4194 }],
            checkLocationsFn: async () => ({
              maxRadiusMeters: 150,
              allMatched: true,
              results: [{ id: 'photo_0', status: 'matched', matchesHouse: true, distanceMeters: 8 }],
            }),
            preparePhotoFn: async (file, index) => ({
              index,
              fileName: file.name,
              fullDataUrl: 'data:image/jpeg;base64,full_0',
              previewDataUrl: 'data:image/jpeg;base64,prev_0',
              sharpness: 72,
            }),
            bucketPhotosFn,
          }}
        />
      );
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(bucketPhotosFn).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('Check Photo Location');
    expect(container.textContent).toContain("Saved 1 Item to Grandma Rose's House");
    expect(container.textContent).toContain('Brass Pocket Compass');
  });

  it('extracts EXIF GPS even when preceded by >120 KB of UltraHDR header segments and returns null when stripped', async () => {
    const makeSegment = (marker: number, payload: Uint8Array): Uint8Array<ArrayBuffer> => {
      const seg = new Uint8Array(4 + payload.length);
      seg[0] = 0xff;
      seg[1] = marker;
      const view = new DataView(seg.buffer);
      view.setUint16(2, payload.length + 2, false);
      seg.set(payload, 4);
      return seg;
    };

    const gpsOffset = 26;
    const latOffset = gpsOffset + 54;
    const lonOffset = latOffset + 24;
    const exifPayload = new Uint8Array(6 + lonOffset + 24);
    exifPayload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0); // "Exif\0\0"
    const tiff = new DataView(exifPayload.buffer, 6);
    tiff.setUint16(0, 0x4949, false); // "II" little-endian
    tiff.setUint16(2, 42, true);
    tiff.setUint32(4, 8, true);
    tiff.setUint16(8, 1, true);
    tiff.setUint16(10, 0x8825, true); // GPSInfo tag
    tiff.setUint16(12, 4, true);
    tiff.setUint32(14, 1, true);
    tiff.setUint32(18, gpsOffset, true);
    tiff.setUint32(22, 0, true);

    let p = gpsOffset;
    tiff.setUint16(p, 4, true);
    p += 2;
    // GPSLatitudeRef = 'N'
    tiff.setUint16(p, 1, true);
    tiff.setUint16(p + 2, 2, true);
    tiff.setUint32(p + 4, 2, true);
    exifPayload[6 + p + 8] = 0x4e;
    p += 12;
    // GPSLatitude = 37 deg 46 min 30 sec
    tiff.setUint16(p, 2, true);
    tiff.setUint16(p + 2, 5, true);
    tiff.setUint32(p + 4, 3, true);
    tiff.setUint32(p + 8, latOffset, true);
    p += 12;
    // GPSLongitudeRef = 'W'
    tiff.setUint16(p, 3, true);
    tiff.setUint16(p + 2, 2, true);
    tiff.setUint32(p + 4, 2, true);
    exifPayload[6 + p + 8] = 0x57;
    p += 12;
    // GPSLongitude = 122 deg 25 min 10 sec
    tiff.setUint16(p, 4, true);
    tiff.setUint16(p + 2, 5, true);
    tiff.setUint32(p + 4, 3, true);
    tiff.setUint32(p + 8, lonOffset, true);
    p += 12;
    tiff.setUint32(p, 0, true);

    tiff.setUint32(latOffset, 37, true);
    tiff.setUint32(latOffset + 4, 1, true);
    tiff.setUint32(latOffset + 8, 46, true);
    tiff.setUint32(latOffset + 12, 1, true);
    tiff.setUint32(latOffset + 16, 30, true);
    tiff.setUint32(latOffset + 20, 1, true);

    tiff.setUint32(lonOffset, 122, true);
    tiff.setUint32(lonOffset + 4, 1, true);
    tiff.setUint32(lonOffset + 8, 25, true);
    tiff.setUint32(lonOffset + 12, 1, true);
    tiff.setUint32(lonOffset + 16, 10, true);
    tiff.setUint32(lonOffset + 20, 1, true);

    const padSeg = makeSegment(0xe2, new Uint8Array(60000));
    const exifSeg = makeSegment(0xe1, exifPayload);
    const ultraHdrFile = new File(
      [new Uint8Array([0xff, 0xd8]), padSeg, padSeg, exifSeg, new Uint8Array([0xff, 0xd9])],
      'ultrahdr.jpg',
      { type: 'image/jpeg' }
    );
    const strippedFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], 'stripped.jpg', {
      type: 'image/jpeg',
    });

    const coords = await extractUploadedPhotosGps([ultraHdrFile, strippedFile]);
    expect(coords[0].id).toBe('photo_0');
    expect(coords[0].lat).toBeCloseTo(37.775, 3);
    expect(coords[0].lng).toBeCloseTo(-122.4194, 3);
    expect(coords[1]).toEqual({ id: 'photo_1', lat: null, lng: null });
  });
});
