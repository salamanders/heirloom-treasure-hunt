import type { BoundingBox2D, ScoutCandidate } from '../types/history';

export interface BufferedFrame {
  dataUrl?: string;
  getDataUrl?: () => string;
  sharpnessScore: number;
  capturedAtMs: number;
  smallGray: Uint8Array;
  gray64?: Uint8Array;
}

export function materializeFrameDataUrl(frame: BufferedFrame): string {
  if (frame.dataUrl) {
    return frame.dataUrl;
  }
  if (frame.getDataUrl) {
    const encoded = frame.getDataUrl();
    frame.dataUrl = encoded;
    return encoded;
  }
  return '';
}

export interface CandidateSelectionDecision {
  mode: 'none' | 'exploring' | 'guide-closer' | 'auto-lock';
  primary?: ScoutCandidate;
  candidates: ScoutCandidate[];
  guidanceText: string;
}

const SMALL_GRID_SIZE = 32;

export const MIN_VISUAL_DETAIL_SCORE = 5.0;

/**
 * Center-weighted mean local gradient across a grayscale image.
 * Blank walls, ceilings, floors, or covered lenses score well below MIN_VISUAL_DETAIL_SCORE,
 * filtering empty frames on-device at zero cloud cost.
 */
export function computeVisualDetailScore(
  gray: Uint8Array,
  width: number,
  height: number
): number {
  if (width < 3 || height < 3 || gray.length < width * height) {
    return 0;
  }

  const xMin = width * 0.2;
  const xMax = width * 0.8;
  const yMin = height * 0.2;
  const yMax = height * 0.8;

  let weightedSum = 0;
  let totalWeight = 0;

  for (let y = 0; y < height - 1; y++) {
    const row = y * width;
    const inCenterY = y >= yMin && y <= yMax;
    for (let x = 0; x < width - 1; x++) {
      const idx = row + x;
      const gx = Math.abs(gray[idx + 1] - gray[idx]);
      const gy = Math.abs(gray[idx + width] - gray[idx]);
      const weight = inCenterY && x >= xMin && x <= xMax ? 1.5 : 0.75;
      weightedSum += (gx + gy) * weight;
      totalWeight += weight;
    }
  }

  if (totalWeight <= 0) return 0;
  return Math.round((weightedSum / totalWeight) * 100) / 100;
}

/**
 * Computes a normalized 0–100 sharpness score using grayscale 3x3 Laplacian variance.
 * Higher values mean crisper edges and less hand-shake blur.
 */
export function computeLaplacianSharpness(
  data: Uint8ClampedArray,
  width: number,
  height: number
): number {
  if (width < 3 || height < 3 || data.length < width * height * 4) {
    return 0;
  }

  const lumAt = (pixelIdx: number): number => {
    const offset = pixelIdx * 4;
    return 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2];
  };

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  // Sample interior pixels with a stride on large images for fast scoring without allocating a full-frame buffer.
  const step = Math.max(1, Math.floor(Math.min(width, height) / 160));
  for (let y = 1; y < height - 1; y += step) {
    const row = y * width;
    for (let x = 1; x < width - 1; x += step) {
      const idx = row + x;
      const lap =
        lumAt(idx - width) +
        lumAt(idx + width) +
        lumAt(idx - 1) +
        lumAt(idx + 1) -
        4 * lumAt(idx);
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }

  if (count === 0) return 0;
  const mean = sum / count;
  const variance = Math.max(0, sumSq / count - mean * mean);

  // Smooth logarithmic curve giving crisp high-contrast photos headroom around 65–98 and blurred around 15–55.
  const normalized = Math.min(100, (Math.log1p(variance) / Math.log1p(6500)) * 100);
  return Math.round(normalized * 10) / 10;
}

let scratchCanvas: HTMLCanvasElement | null = null;

function rgbaToGrayUint8(data: Uint8ClampedArray, pixelCount: number): Uint8Array {
  const gray = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    gray[i] = Math.round(0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]);
  }
  return gray;
}

export function sampleSourceCropToGray(
  source: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  gridSize: number
): Uint8Array {
  if (!scratchCanvas) {
    scratchCanvas = document.createElement('canvas');
  }
  if (scratchCanvas.width !== gridSize || scratchCanvas.height !== gridSize) {
    scratchCanvas.width = gridSize;
    scratchCanvas.height = gridSize;
  }
  const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return new Uint8Array(gridSize * gridSize);

  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, gridSize, gridSize);
  const img = ctx.getImageData(0, 0, gridSize, gridSize).data;
  return rgbaToGrayUint8(img, gridSize * gridSize);
}

export function extractSmallGrayscale(
  canvas: HTMLCanvasElement,
  gridSize: number = SMALL_GRID_SIZE
): Uint8Array {
  return sampleSourceCropToGray(canvas, 0, 0, canvas.width, canvas.height, gridSize);
}

/**
 * Mean absolute luminance difference (0–255) between two downsampled frames.
 */
export function computeFrameDelta(
  prevSmallGray: Uint8Array,
  currSmallGray: Uint8Array
): number {
  const len = Math.min(prevSmallGray.length, currSmallGray.length);
  if (len === 0) return 255;
  let total = 0;
  for (let i = 0; i < len; i++) {
    total += Math.abs(prevSmallGray[i] - currSmallGray[i]);
  }
  return total / len;
}

export interface CameraPanInspection {
  panned: boolean;
  cornerCount: number;
  stationaryCornerCount: number;
  changedTilesCount: number;
  totalTiles: number;
}

/**
 * Determines whether the whole camera view panned or tilted away from a steady anchor frame,
 * while ignoring localized foreground movement (such as a person moving their head or hand
 * in front of a still camera), camera auto-exposure brightness shifts on bright lamps,
 * and natural ±3-cell (~4.7%) handheld phone sway when reaching to tap.
 */
export function inspectCameraPanFromAnchor(
  anchorGray: Uint8Array,
  currGray: Uint8Array,
  gridSize: number = 64
): CameraPanInspection {
  const expected = gridSize * gridSize;
  if (gridSize < 16 || anchorGray.length < expected || currGray.length < expected) {
    return {
      panned: false,
      cornerCount: 0,
      stationaryCornerCount: 0,
      changedTilesCount: 0,
      totalTiles: 0,
    };
  }

  const tileSpan = Math.max(4, Math.floor(gridSize / 8));
  const tilesPerAxis = Math.floor(gridSize / tileSpan);
  const totalTiles = tilesPerAxis * tilesPerAxis;
  const gradPairs = tileSpan * (tileSpan - 1);
  const swayRadius = Math.max(1, Math.round((gridSize * 3) / 64));

  let cornerCount = 0;
  let stationaryCornerCount = 0;
  let changedTilesCount = 0;

  for (let ty = 0; ty < tilesPerAxis; ty++) {
    const y0 = ty * tileSpan;
    for (let tx = 0; tx < tilesPerAxis; tx++) {
      const x0 = tx * tileSpan;
      let aMin = 255;
      let aMax = 0;
      let aSum = 0;
      let gxSum = 0;
      let gySum = 0;

      for (let py = y0; py < y0 + tileSpan; py++) {
        const row = py * gridSize;
        for (let px = x0; px < x0 + tileSpan; px++) {
          const v = anchorGray[row + px];
          aSum += v;
          if (v < aMin) aMin = v;
          if (v > aMax) aMax = v;
          if (px + 1 < x0 + tileSpan) {
            gxSum += Math.abs(anchorGray[row + px + 1] - v);
          }
          if (py + 1 < y0 + tileSpan) {
            gySum += Math.abs(anchorGray[(py + 1) * gridSize + px] - v);
          }
        }
      }

      const gxMean = gradPairs > 0 ? gxSum / gradPairs : 0;
      const gyMean = gradPairs > 0 ? gySum / gradPairs : 0;
      const is2DCorner = aMax - aMin >= 18 && gxMean >= 3.2 && gyMean >= 3.2;

      let bestZeroMeanRms = 255;
      let bestRawRms = 255;
      for (let dy = -swayRadius; dy <= swayRadius; dy++) {
        const pyStart = Math.max(y0, -dy);
        const pyEnd = Math.min(y0 + tileSpan, gridSize - dy);
        if (pyEnd <= pyStart) continue;

        for (let dx = -swayRadius; dx <= swayRadius; dx++) {
          const pxStart = Math.max(x0, -dx);
          const pxEnd = Math.min(x0 + tileSpan, gridSize - dx);
          if (pxEnd <= pxStart) continue;

          const count = (pyEnd - pyStart) * (pxEnd - pxStart);
          if (count < 16) continue;

          let subASum = 0;
          let subCSum = 0;
          for (let py = pyStart; py < pyEnd; py++) {
            const aRow = py * gridSize;
            const cRow = (py + dy) * gridSize;
            for (let px = pxStart; px < pxEnd; px++) {
              subASum += anchorGray[aRow + px];
              subCSum += currGray[cRow + px + dx];
            }
          }
          const meanOffset = (subASum - subCSum) / count;

          let zmSqSum = 0;
          let rawSqSum = 0;
          for (let py = pyStart; py < pyEnd; py++) {
            const aRow = py * gridSize;
            const cRow = (py + dy) * gridSize;
            for (let px = pxStart; px < pxEnd; px++) {
              const rawD = anchorGray[aRow + px] - currGray[cRow + px + dx];
              const zmD = rawD - meanOffset;
              rawSqSum += rawD * rawD;
              zmSqSum += zmD * zmD;
            }
          }

          const zmRms = Math.sqrt(zmSqSum / count);
          if (zmRms < bestZeroMeanRms) {
            bestZeroMeanRms = zmRms;
          }
          const rawRms = Math.sqrt(rawSqSum / count);
          if (rawRms < bestRawRms) {
            bestRawRms = rawRms;
          }
        }
      }

      if (bestZeroMeanRms >= 11.5 || (aSum > 0 && bestRawRms >= 36)) {
        changedTilesCount++;
      }

      // Require both horizontal and vertical gradients (2D corner/texture) so 1D shelf/shoulder
      // lines cannot slide invisibly along their own axis during a camera pan (aperture problem).
      if (is2DCorner) {
        cornerCount++;
        if (bestZeroMeanRms < 11.5) {
          stationaryCornerCount++;
        }
      }
    }
  }

  let panned: boolean;
  if (cornerCount >= 1) {
    if (
      (cornerCount === 1 &&
        stationaryCornerCount === 1 &&
        changedTilesCount < totalTiles * 0.5) ||
      (stationaryCornerCount >= 2 && changedTilesCount < totalTiles * 0.65) ||
      (stationaryCornerCount >= 3 && stationaryCornerCount / cornerCount >= 0.18)
    ) {
      panned = false;
    } else {
      panned = true;
    }
  } else {
    panned = changedTilesCount >= Math.ceil(totalTiles * 0.4);
  }

  return {
    panned,
    cornerCount,
    stationaryCornerCount,
    changedTilesCount,
    totalTiles,
  };
}

export function didCameraPanFromAnchor(
  anchorGray: Uint8Array,
  currGray: Uint8Array,
  gridSize: number = 64
): boolean {
  return inspectCameraPanFromAnchor(anchorGray, currGray, gridSize).panned;
}

export function computeBoxIoU(a: BoundingBox2D, b: BoundingBox2D): number {
  const interYMin = Math.max(a[0], b[0]);
  const interXMin = Math.max(a[1], b[1]);
  const interYMax = Math.min(a[2], b[2]);
  const interXMax = Math.min(a[3], b[3]);
  const interH = Math.max(0, interYMax - interYMin);
  const interW = Math.max(0, interXMax - interXMin);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;

  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - interArea;
  return union > 0 ? interArea / union : 0;
}

/**
 * Compact 64-bit average perceptual hash represented as a 16-char hex string.
 * Prevents re-sending an unchanged room view to Gemini.
 */
export function computeScenePerceptualHash(smallGray: Uint8Array): string {
  const buckets = new Float64Array(64);
  const bucketCounts = new Uint32Array(64);
  for (let i = 0; i < smallGray.length; i++) {
    const bucket = Math.floor((i * 64) / smallGray.length);
    buckets[bucket] += smallGray[i];
    bucketCounts[bucket]++;
  }

  let avgSum = 0;
  for (let b = 0; b < 64; b++) {
    if (bucketCounts[b] > 0) buckets[b] /= bucketCounts[b];
    avgSum += buckets[b];
  }
  const overallAvg = avgSum / 64;

  let hex = '';
  for (let nibbleIdx = 0; nibbleIdx < 16; nibbleIdx++) {
    let nibble = 0;
    for (let bit = 0; bit < 4; bit++) {
      if (buckets[nibbleIdx * 4 + bit] >= overallAvg) {
        nibble |= 1 << (3 - bit);
      }
    }
    hex += nibble.toString(16);
  }
  return hex;
}

export function sceneHashDistance(hashA: string, hashB: string): number {
  if (!hashA || !hashB || hashA.length !== hashB.length) return 64;
  let distance = 0;
  for (let i = 0; i < hashA.length; i++) {
    let xor = parseInt(hashA[i], 16) ^ parseInt(hashB[i], 16);
    while (xor > 0) {
      distance += xor & 1;
      xor >>= 1;
    }
  }
  return distance;
}

/**
 * Rolling burst buffer that keeps the last N frames from a ~1.2s settle window
 * and returns the single least-blurry shot so shaky hands still get crisp photos.
 */
export class RollingSharpFrameBuffer {
  private readonly maxFrames: number;
  private frames: BufferedFrame[] = [];

  constructor(maxFrames: number = 6) {
    this.maxFrames = Math.max(1, maxFrames);
  }

  push(frame: BufferedFrame): void {
    this.frames.push(frame);
    if (this.frames.length > this.maxFrames) {
      this.frames.shift();
    }
  }

  getSharpest(): BufferedFrame | null {
    if (this.frames.length === 0) return null;
    let best = this.frames[0];
    for (let i = 1; i < this.frames.length; i++) {
      if (this.frames[i].sharpnessScore >= best.sharpnessScore) {
        best = this.frames[i];
      }
    }
    return best;
  }

  clear(): void {
    this.frames = [];
  }

  get size(): number {
    return this.frames.length;
  }
}

/**
 * Detects when the phone has been set down on a table (prolonged near-zero motion)
 * so cloud Gemini calls pause automatically and wake back up when picked up.
 */
export class RestingPhoneDetector {
  private readonly restThresholdMs: number;
  private readonly motionEpsilon: number;
  private lastMotionAtMs: number;
  private isRestingState = false;

  constructor(restThresholdMs: number = 90_000, motionEpsilon: number = 2.6) {
    this.restThresholdMs = restThresholdMs;
    this.motionEpsilon = motionEpsilon;
    this.lastMotionAtMs = 0;
  }

  reset(nowMs: number): void {
    this.lastMotionAtMs = nowMs;
    this.isRestingState = false;
  }

  update(frameDelta: number, nowMs: number, accelMagnitudeDelta: number = 0): {
    isResting: boolean;
    justPaused: boolean;
    justWoke: boolean;
    idleSeconds: number;
  } {
    if (this.lastMotionAtMs === 0) {
      this.lastMotionAtMs = nowMs;
    }

    const moved = frameDelta >= this.motionEpsilon || accelMagnitudeDelta >= 0.45;
    let justPaused = false;
    let justWoke = false;

    if (moved) {
      this.lastMotionAtMs = nowMs;
      if (this.isRestingState) {
        this.isRestingState = false;
        justWoke = true;
      }
    } else if (!this.isRestingState && nowMs - this.lastMotionAtMs >= this.restThresholdMs) {
      this.isRestingState = true;
      justPaused = true;
    }

    return {
      isResting: this.isRestingState,
      justPaused,
      justWoke,
      idleSeconds: Math.max(0, Math.floor((nowMs - this.lastMotionAtMs) / 1000)),
    };
  }
}

export function getBoxAreaRatio(box: BoundingBox2D): number {
  const [ymin, xmin, ymax, xmax] = box;
  const h = Math.max(0, Math.min(1000, ymax) - Math.max(0, ymin));
  const w = Math.max(0, Math.min(1000, xmax) - Math.max(0, xmin));
  return (w * h) / 1_000_000;
}

function getBoxCenterOffsetFromMiddle(box: BoundingBox2D): number {
  const [ymin, xmin, ymax, xmax] = box;
  const cy = (ymin + ymax) / 2;
  const cx = (xmin + xmax) / 2;
  return Math.hypot(cx - 500, cy - 500);
}

/**
 * Computes the exact source sub-rectangle visible under CSS `object-fit: cover`
 * so sampling, cropping, and overlay boxes match what the user sees on screen.
 */
export function computeCoverCropRect(
  videoWidth: number,
  videoHeight: number,
  viewWidth: number,
  viewHeight: number
): { sx: number; sy: number; sw: number; sh: number } {
  const safeVW = Math.max(1, videoWidth);
  const safeVH = Math.max(1, videoHeight);
  const safeViewW = Math.max(1, viewWidth);
  const safeViewH = Math.max(1, viewHeight);

  if (videoWidth <= 0 || videoHeight <= 0 || viewWidth <= 0 || viewHeight <= 0) {
    return { sx: 0, sy: 0, sw: safeVW, sh: safeVH };
  }

  const videoAspect = safeVW / safeVH;
  const viewAspect = safeViewW / safeViewH;

  if (videoAspect > viewAspect) {
    const sh = safeVH;
    const sw = safeVH * viewAspect;
    return { sx: (safeVW - sw) / 2, sy: 0, sw, sh };
  }

  const sw = safeVW;
  const sh = safeVW / viewAspect;
  return { sx: 0, sy: (safeVH - sh) / 2, sw, sh };
}

/**
 * Only draw a pointer arrow for small, off-center targets.
 * Suppresses arrows when an item already fills a large share of the frame or sits near the middle.
 */
function shouldShowPointerArrow(box: BoundingBox2D): boolean {
  if (getBoxAreaRatio(box) >= 0.22) {
    return false;
  }
  return getBoxCenterOffsetFromMiddle(box) > 150;
}

/**
 * Computes safe arrow endpoints strictly inside the canvas margins so an arrow
 * can never hug a screen border or point off-screen.
 */
export function computePointerArrowEndpoints(
  box: BoundingBox2D,
  width: number,
  height: number
): { fromX: number; fromY: number; toX: number; toY: number } | null {
  if (!shouldShowPointerArrow(box) || width < 100 || height < 100) {
    return null;
  }

  const margin = 36;
  const clampX = (v: number) => Math.max(margin, Math.min(width - margin, v));
  const clampY = (v: number) => Math.max(margin, Math.min(height - margin, v));

  const [ymin, xmin, ymax, xmax] = box;
  const cx = ((xmin + xmax) / 2000) * width;
  const cy = ((ymin + ymax) / 2000) * height;
  const midX = width / 2;
  const midY = height / 2;

  const dx = cx - midX;
  const dy = cy - midY;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return null;

  const ux = dx / dist;
  const uy = dy / dist;

  // Compute the box half-extent projected along the approach direction so the tip stops cleanly before the box center.
  const halfW = Math.max(0, (xmax - xmin) / 2000) * width;
  const halfH = Math.max(0, (ymax - ymin) / 2000) * height;
  const insetAlong =
    Math.min(
      Math.abs(ux) > 0.001 ? halfW / Math.abs(ux) : Number.POSITIVE_INFINITY,
      Math.abs(uy) > 0.001 ? halfH / Math.abs(uy) : Number.POSITIVE_INFINITY
    ) + 12;

  const fromX = clampX(midX + dx * 0.22);
  const fromY = clampY(midY + dy * 0.22);
  const rawTipDist = Math.max(dist * 0.3, Math.min(dist - insetAlong, dist * 0.85));
  const toX = clampX(midX + ux * rawTipDist);
  const toY = clampY(midY + uy * rawTipDist);

  if (Math.hypot(toX - fromX, toY - fromY) < 28) {
    return null;
  }

  return { fromX, fromY, toX, toY };
}

/**
 * Decides hands-free Exploring <-> Focusing progression without ever hiding the live camera:
 * - Already-captured items (`matchedExistingItemId`) never hijack focus away from unfound items,
 *   while still remaining in `candidates` so their rank tag / live status float in the world.
 * - Single dominant unfound item filling >= 28% of the frame (or >= 22% centered) -> `auto-lock` (Focusing).
 * - Multiple unfound items sharing a shelf or drawer -> `exploring` (all lit up live in the viewfinder;
 *   user can lean closer to any item hands-free or touch its floating label).
 * - Single distant unfound item -> `guide-closer` (live bounding box + directional arrow).
 */
export function classifyCandidateSelection(
  candidates: ScoutCandidate[]
): CandidateSelectionDecision {
  if (!candidates || candidates.length === 0) {
    return {
      mode: 'none',
      candidates: [],
      guidanceText: 'Slowly point your camera around the room. Keep it steady for a moment.',
    };
  }

  const byAreaDesc = (a: ScoutCandidate, b: ScoutCandidate) =>
    getBoxAreaRatio(b.box2d) - getBoxAreaRatio(a.box2d);

  const unfound = candidates.filter((c) => !c.matchedExistingItemId).sort(byAreaDesc);
  const known = candidates.filter((c) => Boolean(c.matchedExistingItemId)).sort(byAreaDesc);
  const orderedAll = [...unfound, ...known];

  // Only already-known items in view: keep live Exploring glasses active without re-locking.
  if (unfound.length === 0) {
    const primaryKnown = known[0];
    return {
      mode: 'exploring',
      primary: primaryKnown,
      candidates: orderedAll,
      guidanceText:
        known.length === 1
          ? `${primaryKnown.label} is already in your family list. Keep looking around for more finds.`
          : 'These items are already in your family list. Point toward a new spot to keep exploring.',
    };
  }

  const largest = unfound[0];
  const largestArea = getBoxAreaRatio(largest.box2d);
  const largestCenterDist = getBoxCenterOffsetFromMiddle(largest.box2d);

  if (unfound.length === 1) {
    if (largestArea >= 0.28 || (largestArea >= 0.22 && largestCenterDist <= 185)) {
      return {
        mode: 'auto-lock',
        primary: largest,
        candidates: orderedAll,
        guidanceText: `Hold steady — focusing on the ${largest.label}.`,
      };
    }
    return {
      mode: 'guide-closer',
      primary: largest,
      candidates: orderedAll,
      guidanceText: largest.plainInstruction || `Move closer to the ${largest.label}, or touch its label.`,
    };
  }

  // Multiple unfound items in frame: auto-focus if the user physically leaned in so one clearly dominates.
  const secondArea = getBoxAreaRatio(unfound[1].box2d);
  if (
    (largestArea >= 0.38 && largestArea > secondArea * 1.9) ||
    (largestArea >= 0.30 && largestCenterDist <= 145 && largestArea > secondArea * 1.65)
  ) {
    return {
      mode: 'auto-lock',
      primary: largest,
      candidates: orderedAll,
      guidanceText: `Hold steady — focusing on the ${largest.label}.`,
    };
  }

  return {
    mode: 'exploring',
    primary: largest,
    candidates: orderedAll,
    guidanceText: `Spotted ${unfound.length} potential finds. Move closer to one, or touch its label on screen.`,
  };
}

/**
 * Extracts a padded JPEG crop from a canvas using Gemini normalized [ymin, xmin, ymax, xmax] (0..1000) coordinates,
 * along with its real computed Laplacian sharpness score.
 */
export function cropNormalizedBoxWithSharpness(
  sourceCanvas: HTMLCanvasElement,
  box: BoundingBox2D,
  paddingRatio: number = 0.14
): { dataUrl: string; sharpness: number } {
  const [ymin, xmin, ymax, xmax] = box;
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;

  const rawX = (Math.max(0, xmin) / 1000) * sw;
  const rawY = (Math.max(0, ymin) / 1000) * sh;
  const rawW = ((Math.min(1000, xmax) - Math.max(0, xmin)) / 1000) * sw;
  const rawH = ((Math.min(1000, ymax) - Math.max(0, ymin)) / 1000) * sh;

  const padX = rawW * paddingRatio;
  const padY = rawH * paddingRatio;

  const sx = Math.max(0, Math.floor(rawX - padX));
  const sy = Math.max(0, Math.floor(rawY - padY));
  const ex = Math.min(sw, Math.ceil(rawX + rawW + padX));
  const ey = Math.min(sh, Math.ceil(rawY + rawH + padY));
  const cw = Math.max(1, ex - sx);
  const ch = Math.max(1, ey - sy);

  const cropCanvas = document.createElement('canvas');
  const maxDim = 960;
  const scale = Math.min(1, maxDim / Math.max(cw, ch));
  cropCanvas.width = Math.max(1, Math.round(cw * scale));
  cropCanvas.height = Math.max(1, Math.round(ch * scale));

  const ctx = cropCanvas.getContext('2d');
  if (!ctx) return { dataUrl: '', sharpness: 0 };
  ctx.fillStyle = '#F7F3EB';
  ctx.fillRect(0, 0, cropCanvas.width, cropCanvas.height);
  ctx.drawImage(sourceCanvas, sx, sy, cw, ch, 0, 0, cropCanvas.width, cropCanvas.height);

  let sharpness = 0;
  try {
    const imgData = ctx.getImageData(0, 0, cropCanvas.width, cropCanvas.height);
    sharpness = computeLaplacianSharpness(imgData.data, cropCanvas.width, cropCanvas.height);
  } catch {
    sharpness = 0;
  }

  return { dataUrl: cropCanvas.toDataURL('image/jpeg', 0.88), sharpness };
}
