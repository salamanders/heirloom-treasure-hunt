import { describe, expect, it, vi } from 'vitest';
import {
  computeCoverCropRect,
  computePointerArrowEndpoints,
  shouldShowPointerArrow,
} from '../vision/frameAnalyzer';
import {
  LocalPatchTracker,
  MIN_VISUAL_DETAIL_SCORE,
  MultiPatchTracker,
  OnDeviceSceneEmbedder,
  RollingGrayBreadcrumbBuffer,
  computeVisualDetailScore,
} from '../vision/onDeviceVision';

function makeBlankWall(size: number, brightness = 160): Uint8Array {
  return new Uint8Array(size * size).fill(brightness);
}

function paintTexturedObject(
  gray: Uint8Array,
  size: number,
  cx: number,
  cy: number,
  bw: number,
  bh: number
): void {
  const x0 = Math.max(0, Math.floor(cx - bw / 2));
  const y0 = Math.max(0, Math.floor(cy - bh / 2));
  const x1 = Math.min(size - 1, Math.ceil(cx + bw / 2));
  const y1 = Math.min(size - 1, Math.ceil(cy + bh / 2));

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      // Distinctive high-contrast asymmetric pattern (easy to verify translation & scale tracking).
      const relX = (x - x0) / Math.max(1, x1 - x0);
      const relY = (y - y0) / Math.max(1, y1 - y0);
      const ring = relX < 0.18 || relX > 0.82 || relY < 0.18 || relY > 0.82;
      const diag = relX > relY;
      const stripe = Math.floor(relX * 6) % 2 === 0;
      let v = 35;
      if (ring) v = 25;
      else if (diag && stripe) v = 235;
      else if (diag) v = 90;
      else if (stripe) v = 140;
      else v = 245;
      gray[y * size + x] = v;
    }
  }
}

function makeTexturedObjectScene(
  size: number,
  cx: number,
  cy: number,
  bw: number,
  bh: number
): Uint8Array {
  const gray = new Uint8Array(size * size).fill(180);
  paintTexturedObject(gray, size, cx, cy, bw, bh);
  return gray;
}

describe('object-fit cover crop and safe pointer arrow math', () => {
  it('crops horizontally when a landscape video fills a portrait phone viewport', () => {
    const crop = computeCoverCropRect(1280, 720, 390, 580);
    expect(crop.sy).toBe(0);
    expect(crop.sh).toBe(720);
    expect(crop.sw).toBeCloseTo(720 * (390 / 580), 2);
    expect(crop.sx).toBeCloseTo((1280 - crop.sw) / 2, 2);
  });

  it('crops vertically when a portrait video fills a wider viewport', () => {
    const crop = computeCoverCropRect(720, 1280, 390, 580);
    expect(crop.sx).toBe(0);
    expect(crop.sw).toBe(720);
    expect(crop.sh).toBeCloseTo(720 / (390 / 580), 2);
    expect(crop.sy).toBeCloseTo((1280 - crop.sh) / 2, 2);
  });

  it('suppresses pointer arrows on large stained-glass boxes and centered boxes', () => {
    // Large box filling ~86% of screen
    expect(shouldShowPointerArrow([20, 40, 960, 950])).toBe(false);
    expect(computePointerArrowEndpoints([20, 40, 960, 950], 720, 960)).toBeNull();

    // Small centered box
    expect(shouldShowPointerArrow([400, 400, 600, 600])).toBe(false);
    expect(computePointerArrowEndpoints([400, 400, 600, 600], 720, 960)).toBeNull();
  });

  it('keeps pointer arrows strictly inside screen margins for small corner items', () => {
    const w = 720;
    const h = 960;
    const cornerBox: [number, number, number, number] = [40, 40, 220, 220];
    expect(shouldShowPointerArrow(cornerBox)).toBe(true);

    const arrow = computePointerArrowEndpoints(cornerBox, w, h);
    expect(arrow).not.toBeNull();
    expect(arrow!.fromX).toBeGreaterThanOrEqual(36);
    expect(arrow!.fromX).toBeLessThanOrEqual(w - 36);
    expect(arrow!.fromY).toBeGreaterThanOrEqual(36);
    expect(arrow!.fromY).toBeLessThanOrEqual(h - 36);
    expect(arrow!.toX).toBeGreaterThanOrEqual(36);
    expect(arrow!.toX).toBeLessThanOrEqual(w - 36);
    expect(arrow!.toY).toBeGreaterThanOrEqual(36);
    expect(arrow!.toY).toBeLessThanOrEqual(h - 36);
  });
});

describe('On-device visual detail gate and local 2D patch tracker', () => {
  it('filters blank uniform walls below MIN_VISUAL_DETAIL_SCORE while passing textured objects', () => {
    const wall = makeBlankWall(64, 155);
    expect(computeVisualDetailScore(wall, 64, 64)).toBeLessThan(MIN_VISUAL_DETAIL_SCORE);

    const scene = makeTexturedObjectScene(64, 32, 32, 22, 22);
    expect(computeVisualDetailScore(scene, 64, 64)).toBeGreaterThan(MIN_VISUAL_DETAIL_SCORE);
  });

  it('tracks a shifting and scaling object across 64x64 frames and drops when scene changes', () => {
    const size = 64;
    const refFrame = makeTexturedObjectScene(size, 26, 28, 16, 16);
    const scale = 1000 / (size - 1);
    const startBox: [number, number, number, number] = [
      Math.round((28 - 8) * scale),
      Math.round((26 - 8) * scale),
      Math.round((28 + 8) * scale),
      Math.round((26 + 8) * scale),
    ];

    const tracker = new LocalPatchTracker(size);
    expect(tracker.start(refFrame, startBox)).toBe(true);

    // Move right+down slightly and scale up ~12% (walking closer to the item).
    const shiftedScaled = makeTexturedObjectScene(size, 31, 31, 18, 18);
    const tracked = tracker.update(shiftedScaled);
    expect(tracked.tracked).toBe(true);
    expect(tracked.box).not.toBeNull();
    const newCenterX = (tracked.box![1] + tracked.box![3]) / 2;
    const oldCenterX = (startBox[1] + startBox[3]) / 2;
    expect(newCenterX).toBeGreaterThan(oldCenterX);

    // Replace frame completely with blank wall -> tracker immediately drops target.
    const blank = makeBlankWall(size, 180);
    const lost = tracker.update(blank);
    expect(lost.tracked).toBe(false);
    expect(lost.box).toBeNull();
  });

  it('tracks multiple objects simultaneously and drops only missing objects', () => {
    const size = 64;
    const scale = 1000 / (size - 1);
    const toBox = (cx: number, cy: number, bw: number, bh: number): [number, number, number, number] => [
      Math.round((cy - bh / 2) * scale),
      Math.round((cx - bw / 2) * scale),
      Math.round((cy + bh / 2) * scale),
      Math.round((cx + bw / 2) * scale),
    ];

    const frame1 = new Uint8Array(size * size).fill(180);
    paintTexturedObject(frame1, size, 16, 18, 12, 12);
    paintTexturedObject(frame1, size, 46, 20, 12, 12);
    paintTexturedObject(frame1, size, 32, 48, 12, 12);

    const multi = new MultiPatchTracker(size);
    const started = multi.startAll(frame1, [
      { id: 'a', label: 'Brass Clock', color: '#8C3B20', box: toBox(16, 18, 12, 12), isPrimary: true },
      { id: 'b', label: 'Ceramic Vase', color: '#8C3B20', box: toBox(46, 20, 12, 12), isPrimary: false },
      { id: 'c', label: 'Framed Print', color: '#8C3B20', box: toBox(32, 48, 12, 12), isPrimary: false },
    ]);
    expect(started).toBe(3);

    // Frame 2: all three objects shift slightly together.
    const frame2 = new Uint8Array(size * size).fill(180);
    paintTexturedObject(frame2, size, 18, 20, 12, 12);
    paintTexturedObject(frame2, size, 48, 22, 12, 12);
    paintTexturedObject(frame2, size, 34, 50, 12, 12);

    const res2 = multi.updateAll(frame2);
    expect(res2.lostAll).toBe(false);
    expect(res2.boxes.map((b) => b.id)).toEqual(['a', 'b', 'c']);

    // Frame 3: item 'b' is removed; 'a' and 'c' stay tracked.
    const frame3 = new Uint8Array(size * size).fill(180);
    paintTexturedObject(frame3, size, 18, 20, 12, 12);
    paintTexturedObject(frame3, size, 34, 50, 12, 12);

    const res3 = multi.updateAll(frame3);
    expect(res3.lostAll).toBe(false);
    expect(res3.boxes.map((b) => b.id)).toEqual(['a', 'c']);

    // Frame 4: whole view pans to a blank wall -> lostAll triggers cleanly.
    const blank = makeBlankWall(size, 180);
    const res4 = multi.updateAll(blank);
    expect(res4.lostAll).toBe(true);
    expect(res4.boxes).toHaveLength(0);
    expect(multi.activeCount).toBe(0);
  });

  it('catches up across multi-second handheld drift and zoom while Gemini is in flight', () => {
    const size = 64;
    const scale = 1000 / (size - 1);
    const toBox = (cx: number, cy: number, bw: number, bh: number): [number, number, number, number] => [
      Math.round((cy - bh / 2) * scale),
      Math.round((cx - bw / 2) * scale),
      Math.round((cy + bh / 2) * scale),
      Math.round((cx + bw / 2) * scale),
    ];

    // Frame snapped at t=1000ms and sent to Gemini Stage 1.
    const snappedAt1000 = makeTexturedObjectScene(size, 18, 22, 12, 12);
    const geminiBox = toBox(18, 22, 12, 12);

    // Over 3 seconds while Gemini is thinking, handheld drift + walking closer shifts the clock
    // by +18 grid cells horizontally and scales it 1.5x larger (from 12x12 to 18x18).
    const breadcrumbs = new RollingGrayBreadcrumbBuffer(16);
    const trajectory = [
      { t: 1000, cx: 18, cy: 22, s: 12 },
      { t: 1450, cx: 22, cy: 24, s: 13 },
      { t: 1900, cx: 26, cy: 26, s: 14 },
      { t: 2350, cx: 30, cy: 28, s: 15 },
      { t: 2800, cx: 34, cy: 30, s: 17 },
      { t: 3250, cx: 36, cy: 32, s: 18 },
    ];
    for (const step of trajectory) {
      breadcrumbs.push(step.t, makeTexturedObjectScene(size, step.cx, step.cy, step.s, step.s));
    }

    const liveAt3250 = makeTexturedObjectScene(size, 36, 32, 18, 18);

    const multi = new MultiPatchTracker(size);
    const caughtUp = multi.startAndCatchUp(
      snappedAt1000,
      [{ id: 'clock', label: 'Mantel Clock', color: '#8C3B20', box: geminiBox, isPrimary: true }],
      [...breadcrumbs.getSince(1000), liveAt3250]
    );

    expect(caughtUp.lostAll).toBe(false);
    expect(caughtUp.boxes).toHaveLength(1);
    const caughtBox = caughtUp.boxes[0].box;
    const caughtCx = (caughtBox[1] + caughtBox[3]) / 2;
    expect(caughtCx).toBeGreaterThan(500); // Followed clock from ~286 into right half (~571)
  });

  it('tracks a uniform-interior dark clock silhouette against a lighter wall', () => {
    const size = 64;
    const scale = 1000 / (size - 1);
    const makeSolidClockOnWall = (cx: number, cy: number, bw: number, bh: number) => {
      const gray = new Uint8Array(size * size).fill(195);
      const x0 = Math.max(0, Math.floor(cx - bw / 2));
      const y0 = Math.max(0, Math.floor(cy - bh / 2));
      const x1 = Math.min(size - 1, Math.ceil(cx + bw / 2));
      const y1 = Math.min(size - 1, Math.ceil(cy + bh / 2));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          gray[y * size + x] = 28;
        }
      }
      return gray;
    };

    const ref = makeSolidClockOnWall(28, 30, 14, 18);
    const tightBox: [number, number, number, number] = [
      Math.round((30 - 9) * scale),
      Math.round((28 - 7) * scale),
      Math.round((30 + 9) * scale),
      Math.round((28 + 7) * scale),
    ];

    const tracker = new LocalPatchTracker(size);
    expect(tracker.start(ref, tightBox)).toBe(true);

    const moved = makeSolidClockOnWall(32, 31, 15, 19);
    const res = tracker.update(moved);
    expect(res.tracked).toBe(true);
    expect(res.box).not.toBeNull();
  });

  it('holds bounding box without flickering across brief low-confidence blur frames and recovers', () => {
    const size = 64;
    const scale = 1000 / (size - 1);
    const ref = makeTexturedObjectScene(size, 30, 30, 16, 16);
    const box: [number, number, number, number] = [
      Math.round((30 - 8) * scale),
      Math.round((30 - 8) * scale),
      Math.round((30 + 8) * scale),
      Math.round((30 + 8) * scale),
    ];

    const multi = new MultiPatchTracker(size);
    expect(
      multi.startAll(ref, [{ id: 'clock', label: 'Wall Clock', color: '#8C3B20', box, isPrimary: true }])
    ).toBe(1);

    // Three consecutive weak-correlation glare/autofocus frames (textured enough to exceed HARD_LOST_NCC,
    // below TRACK_MATCH_NCC so previous 2-tick threshold would have dropped and flashed the box).
    const glareFrame = new Uint8Array(size * size).fill(180);
    for (let y = 22; y <= 38; y++) {
      for (let x = 22; x <= 38; x++) {
        glareFrame[y * size + x] = x < 30 ? 150 : 195;
      }
    }

    for (let i = 0; i < 3; i++) {
      const held = multi.updateAll(glareFrame);
      expect(held.lostAll).toBe(false);
      expect(held.boxes).toHaveLength(1);
    }

    // Refocused clock frame recovers live tracking cleanly.
    const refocused = makeTexturedObjectScene(size, 32, 31, 17, 17);
    const recovered = multi.updateAll(refocused);
    expect(recovered.lostAll).toBe(false);
    expect(recovered.boxes).toHaveLength(1);
    expect(recovered.boxes[0].confidence).toBeGreaterThanOrEqual(0.5);
  });

  it('closes a late-resolving ImageEmbedder if close() is called while init() is pending', async () => {
    const closeSpy = vi.fn();
    let resolveLoader!: (inst: { embed: () => { embeddings: [] }; close: () => void }) => void;

    const embedder = new OnDeviceSceneEmbedder({
      timeoutMs: 5_000,
      createEmbedder: () =>
        new Promise((resolve) => {
          resolveLoader = resolve;
        }),
    });

    const initPromise = embedder.init();
    embedder.close();

    resolveLoader({ embed: () => ({ embeddings: [] }), close: closeSpy });
    const ready = await initPromise;
    expect(ready).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
