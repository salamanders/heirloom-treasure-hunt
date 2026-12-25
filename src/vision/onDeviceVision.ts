import type { ImageEmbedder } from '@mediapipe/tasks-vision';
import type { BoundingBox2D } from '../types/treasure';
import { logClientWarn } from '../services/clientLogger';

// Verified HTTP 200 with Access-Control-Allow-Origin: * on Dec 24, 2026.
export const MEDIAPIPE_WASM_BASE =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
export const MOBILENET_EMBEDDER_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_small/float32/1/mobilenet_v3_small.tflite';

export const MIN_VISUAL_DETAIL_SCORE = 5.0;

const EMBEDDER_INIT_TIMEOUT_MS = 10_000;
const TRACKER_GRID_SIZE = 64;
const TEMPLATE_SIZE = 14;
const TEMPLATE_CONTEXT_FACTOR = 1.14;
const CANDIDATE_SCALES = [0.88, 0.94, 1.0, 1.07, 1.16] as const;
const FINE_SCALES = [0.97, 1.03] as const;
const MIN_TEMPLATE_STD = 1.4;
const TRACK_MATCH_NCC = 0.50;
const ADAPT_TEMPLATE_NCC = 0.75;
const HARD_LOST_NCC = 0.15;
const MAX_BLUR_HOLD_FRAMES = 6;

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
      const grad = gx + gy;
      const weight = inCenterY && x >= xMin && x <= xMax ? 1.5 : 0.75;
      weightedSum += grad * weight;
      totalWeight += weight;
    }
  }

  if (totalWeight <= 0) return 0;
  return Math.round((weightedSum / totalWeight) * 100) / 100;
}

export interface EmbedderLoaderDeps {
  createEmbedder?: () => Promise<Pick<ImageEmbedder, 'embed' | 'close'>>;
  timeoutMs?: number;
}

/**
 * Lazy singleton wrapper around MediaPipe ImageEmbedder (MobileNetV3-Small on CPU WASM).
 * Uses semantic embeddings to suppress duplicate Stage 1 cloud calls when handheld sway
 * shifts pixels slightly without changing what the camera is looking at.
 * Fails gracefully to null vectors so local perceptual hash fallback always works.
 */
export class OnDeviceSceneEmbedder {
  private embedder: Pick<ImageEmbedder, 'embed' | 'close'> | null = null;
  private initPromise: Promise<boolean> | null = null;
  private failed = false;
  private disposed = false;
  private warnedFallback = false;
  private readonly customLoader?: EmbedderLoaderDeps['createEmbedder'];
  private readonly timeoutMs: number;

  constructor(deps?: EmbedderLoaderDeps) {
    this.customLoader = deps?.createEmbedder;
    this.timeoutMs = deps?.timeoutMs ?? EMBEDDER_INIT_TIMEOUT_MS;
  }

  private warnOnce(reason: string): void {
    if (this.warnedFallback) return;
    this.warnedFallback = true;
    logClientWarn('mediapipe_embedder_fallback', reason);
  }

  async init(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.embedder) return true;
    if (this.failed) return false;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let settledByTimeout = false;
      try {
        const loadTask = (async () => {
          const created = this.customLoader
            ? await this.customLoader()
            : await (async () => {
                const { FilesetResolver, ImageEmbedder: MediaPipeImageEmbedder } =
                  await import('@mediapipe/tasks-vision');
                const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_BASE);
                return MediaPipeImageEmbedder.createFromOptions(vision, {
                  baseOptions: {
                    modelAssetPath: MOBILENET_EMBEDDER_MODEL_URL,
                    delegate: 'CPU',
                  },
                  runningMode: 'IMAGE',
                  l2Normalize: true,
                });
              })();
          if (this.disposed || settledByTimeout) {
            try {
              created.close();
            } catch {
              // ignore close errors on late/disposed instance
            }
            return null;
          }
          return created;
        })();
        // Prevent unhandled rejection if loadTask fails after timeout won the race.
        loadTask.catch(() => {});

        const timeoutTask = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            settledByTimeout = true;
            reject(new Error(`MediaPipe embedder init timed out after ${this.timeoutMs}ms`));
          }, this.timeoutMs);
        });

        const instance = await Promise.race([loadTask, timeoutTask]);
        if (!instance || this.disposed) {
          if (instance) {
            try {
              instance.close();
            } catch {
              // ignore
            }
          }
          return false;
        }
        this.embedder = instance;
        return true;
      } catch (err) {
        this.failed = true;
        if (!this.disposed) {
          this.warnOnce(
            err instanceof Error ? err.message : 'Could not load on-device MediaPipe embedder'
          );
        }
        return false;
      } finally {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
        }
      }
    })();

    return this.initPromise;
  }

  embedCanvas(canvas: HTMLCanvasElement): Float32Array | null {
    if (!this.embedder || this.disposed) return null;
    try {
      const result = this.embedder.embed(canvas);
      const vector = result.embeddings?.[0]?.floatEmbedding;
      if (!vector || vector.length === 0) return null;
      return new Float32Array(vector);
    } catch (err) {
      this.warnOnce(
        err instanceof Error ? err.message : 'MediaPipe embed runtime failed; falling back to hash'
      );
      return null;
    }
  }

  cosineSimilarity(a: Float32Array | null, b: Float32Array | null): number {
    if (!a || !b || a.length === 0 || a.length !== b.length) {
      return 0;
    }
    let dot = 0;
    let magA = 0;
    let magB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      magA += a[i] * a[i];
      magB += b[i] * b[i];
    }
    if (magA <= 0 || magB <= 0) return 0;
    return dot / Math.sqrt(magA * magB);
  }

  close(): void {
    this.disposed = true;
    try {
      this.embedder?.close();
    } catch {
      // ignore close errors
    }
    this.embedder = null;
  }
}

function sampleBilinear(
  gray: Uint8Array,
  gridSize: number,
  x: number,
  y: number
): number {
  const cx = Math.max(0, Math.min(gridSize - 1, x));
  const cy = Math.max(0, Math.min(gridSize - 1, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(gridSize - 1, x0 + 1);
  const y1 = Math.min(gridSize - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;

  const v00 = gray[y0 * gridSize + x0];
  const v10 = gray[y0 * gridSize + x1];
  const v01 = gray[y1 * gridSize + x0];
  const v11 = gray[y1 * gridSize + x1];

  const top = v00 + (v10 - v00) * fx;
  const bottom = v01 + (v11 - v01) * fx;
  return top + (bottom - top) * fy;
}

function extractNormalizedTemplate(
  gray: Uint8Array,
  gridSize: number,
  cx: number,
  cy: number,
  bw: number,
  bh: number
): { values: Float32Array; std: number } {
  const total = TEMPLATE_SIZE * TEMPLATE_SIZE;
  const raw = new Float32Array(total);
  const xStart = cx - bw / 2;
  const yStart = cy - bh / 2;
  const denom = TEMPLATE_SIZE - 1;

  let sum = 0;
  for (let ty = 0; ty < TEMPLATE_SIZE; ty++) {
    const sy = yStart + (ty / denom) * bh;
    for (let tx = 0; tx < TEMPLATE_SIZE; tx++) {
      const sx = xStart + (tx / denom) * bw;
      const val = sampleBilinear(gray, gridSize, sx, sy);
      raw[ty * TEMPLATE_SIZE + tx] = val;
      sum += val;
    }
  }

  const mean = sum / total;
  let sqSum = 0;
  for (let i = 0; i < total; i++) {
    const centered = raw[i] - mean;
    raw[i] = centered;
    sqSum += centered * centered;
  }

  const norm = Math.sqrt(sqSum);
  const std = norm / Math.sqrt(total);
  if (norm > 1e-6) {
    for (let i = 0; i < total; i++) {
      raw[i] /= norm;
    }
  }

  return { values: raw, std };
}

const nccPatchScratch = new Float32Array(TEMPLATE_SIZE * TEMPLATE_SIZE);

function computeNcc(
  template: Float32Array,
  gray: Uint8Array,
  gridSize: number,
  cx: number,
  cy: number,
  bw: number,
  bh: number
): number {
  const total = TEMPLATE_SIZE * TEMPLATE_SIZE;
  const xStart = cx - bw / 2;
  const yStart = cy - bh / 2;
  const denom = TEMPLATE_SIZE - 1;

  // Reject candidates pushed substantially outside the frame.
  if (
    xStart < -bw * 0.25 ||
    yStart < -bh * 0.25 ||
    xStart + bw > gridSize - 1 + bw * 0.25 ||
    yStart + bh > gridSize - 1 + bh * 0.25
  ) {
    return -1;
  }

  const patch = nccPatchScratch;
  let sum = 0;
  for (let ty = 0; ty < TEMPLATE_SIZE; ty++) {
    const sy = yStart + (ty / denom) * bh;
    for (let tx = 0; tx < TEMPLATE_SIZE; tx++) {
      const sx = xStart + (tx / denom) * bw;
      const val = sampleBilinear(gray, gridSize, sx, sy);
      patch[ty * TEMPLATE_SIZE + tx] = val;
      sum += val;
    }
  }

  const mean = sum / total;
  let dot = 0;
  let sqSum = 0;
  for (let i = 0; i < total; i++) {
    const centered = patch[i] - mean;
    dot += template[i] * centered;
    sqSum += centered * centered;
  }

  const norm = Math.sqrt(sqSum);
  if (norm < 1e-4) return -1;
  return dot / norm;
}

function clampBox(cx: number, cy: number, bw: number, bh: number): BoundingBox2D {
  const halfW = bw / 2;
  const halfH = bh / 2;
  const ymin = Math.max(0, Math.min(1000, Math.round(cy - halfH)));
  const xmin = Math.max(0, Math.min(1000, Math.round(cx - halfW)));
  const ymax = Math.max(ymin + 10, Math.min(1000, Math.round(cy + halfH)));
  const xmax = Math.max(xmin + 10, Math.min(1000, Math.round(cx + halfW)));
  return [ymin, xmin, ymax, xmax];
}

/**
 * Lightweight on-device 2D patch tracker operating on 64x64 grayscale frames.
 * Follows a Gemini-spotted bounding box in real time as the user walks closer,
 * and drops tracking cleanly if the user pans away so boxes/arrows never lag off-screen.
 */
export class LocalPatchTracker {
  private readonly gridSize: number;
  private template: Float32Array | null = null;
  private cxNorm = 500;
  private cyNorm = 500;
  private bwNorm = 200;
  private bhNorm = 200;
  private active = false;
  private lostCount = 0;

  constructor(gridSize: number = TRACKER_GRID_SIZE) {
    this.gridSize = gridSize;
  }

  private toContextPatchSpan(bwGrid: number, bhGrid: number): { pw: number; ph: number } {
    return {
      pw: Math.max(4, Math.min(this.gridSize - 1, bwGrid * TEMPLATE_CONTEXT_FACTOR)),
      ph: Math.max(4, Math.min(this.gridSize - 1, bhGrid * TEMPLATE_CONTEXT_FACTOR)),
    };
  }

  start(refGray: Uint8Array, box: BoundingBox2D): boolean {
    if (refGray.length < this.gridSize * this.gridSize) {
      this.clear();
      return false;
    }

    const [ymin, xmin, ymax, xmax] = box;
    const bwNorm = Math.max(40, Math.min(980, xmax - xmin));
    const bhNorm = Math.max(40, Math.min(980, ymax - ymin));
    const cxNorm = (xmin + xmax) / 2;
    const cyNorm = (ymin + ymax) / 2;

    const scale = (this.gridSize - 1) / 1000;
    const { pw, ph } = this.toContextPatchSpan(bwNorm * scale, bhNorm * scale);
    const { values, std } = extractNormalizedTemplate(
      refGray,
      this.gridSize,
      cxNorm * scale,
      cyNorm * scale,
      pw,
      ph
    );

    if (std < MIN_TEMPLATE_STD) {
      this.clear();
      return false;
    }

    this.template = values;
    this.cxNorm = cxNorm;
    this.cyNorm = cyNorm;
    this.bwNorm = bwNorm;
    this.bhNorm = bhNorm;
    this.active = true;
    this.lostCount = 0;
    return true;
  }

  update(currGray: Uint8Array): {
    tracked: boolean;
    box: BoundingBox2D | null;
    confidence: number;
  } {
    if (!this.active || !this.template || currGray.length < this.gridSize * this.gridSize) {
      return { tracked: false, box: null, confidence: 0 };
    }

    const scale = (this.gridSize - 1) / 1000;
    const baseCx = this.cxNorm * scale;
    const baseCy = this.cyNorm * scale;
    const baseBw = Math.max(4, this.bwNorm * scale);
    const baseBh = Math.max(4, this.bhNorm * scale);

    let bestScore = -1;
    let bestCx = baseCx;
    let bestCy = baseCy;
    let bestBw = baseBw;
    let bestBh = baseBh;

    // Coarse search: step 2 within +/- 12 grid cells across bidirectional scale factors.
    for (const s of CANDIDATE_SCALES) {
      const bw = Math.min(this.gridSize - 1, baseBw * s);
      const bh = Math.min(this.gridSize - 1, baseBh * s);
      const { pw, ph } = this.toContextPatchSpan(bw, bh);
      for (let dy = -12; dy <= 12; dy += 2) {
        const cy = baseCy + dy;
        for (let dx = -12; dx <= 12; dx += 2) {
          const cx = baseCx + dx;
          const score = computeNcc(this.template, currGray, this.gridSize, cx, cy, pw, ph);
          if (score > bestScore) {
            bestScore = score;
            bestCx = cx;
            bestCy = cy;
            bestBw = bw;
            bestBh = bh;
          }
        }
      }
    }

    // Fine search: step 1 around best coarse match + gentle scale refinement.
    const refineCx = bestCx;
    const refineCy = bestCy;
    const refineBw = bestBw;
    const refineBh = bestBh;
    const { pw: refinePw, ph: refinePh } = this.toContextPatchSpan(refineBw, refineBh);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const score = computeNcc(
          this.template,
          currGray,
          this.gridSize,
          refineCx + dx,
          refineCy + dy,
          refinePw,
          refinePh
        );
        if (score > bestScore) {
          bestScore = score;
          bestCx = refineCx + dx;
          bestCy = refineCy + dy;
        }
      }
    }

    for (const fs of FINE_SCALES) {
      const bw = Math.min(this.gridSize - 1, refineBw * fs);
      const bh = Math.min(this.gridSize - 1, refineBh * fs);
      const { pw, ph } = this.toContextPatchSpan(bw, bh);
      const score = computeNcc(this.template, currGray, this.gridSize, bestCx, bestCy, pw, ph);
      if (score > bestScore) {
        bestScore = score;
        bestBw = bw;
        bestBh = bh;
      }
    }

    if (bestScore >= TRACK_MATCH_NCC) {
      const nextCxNorm = bestCx / scale;
      const nextCyNorm = bestCy / scale;
      const nextBwNorm = bestBw / scale;
      const nextBhNorm = bestBh / scale;

      this.cxNorm = 0.3 * this.cxNorm + 0.7 * nextCxNorm;
      this.cyNorm = 0.3 * this.cyNorm + 0.7 * nextCyNorm;
      this.bwNorm = Math.max(40, Math.min(980, 0.3 * this.bwNorm + 0.7 * nextBwNorm));
      this.bhNorm = Math.max(40, Math.min(980, 0.3 * this.bhNorm + 0.7 * nextBhNorm));
      this.lostCount = 0;

      // Gently adapt the template on high-confidence matches so new close-up details
      // (such as clock numerals as the user walks closer) do not break tracking.
      if (bestScore >= ADAPT_TEMPLATE_NCC) {
        const { pw, ph } = this.toContextPatchSpan(this.bwNorm * scale, this.bhNorm * scale);
        const adapted = extractNormalizedTemplate(
          currGray,
          this.gridSize,
          this.cxNorm * scale,
          this.cyNorm * scale,
          pw,
          ph
        );
        if (adapted.std >= MIN_TEMPLATE_STD) {
          let sqSum = 0;
          for (let i = 0; i < this.template.length; i++) {
            const blended = 0.9 * this.template[i] + 0.1 * adapted.values[i];
            this.template[i] = blended;
            sqSum += blended * blended;
          }
          const norm = Math.sqrt(sqSum);
          if (norm > 1e-6) {
            for (let i = 0; i < this.template.length; i++) {
              this.template[i] /= norm;
            }
          }
        }
      }

      return {
        tracked: true,
        box: clampBox(this.cxNorm, this.cyNorm, this.bwNorm, this.bhNorm),
        confidence: bestScore,
      };
    }

    this.lostCount += 1;
    if (bestScore <= HARD_LOST_NCC || this.lostCount >= MAX_BLUR_HOLD_FRAMES) {
      this.active = false;
      this.template = null;
    }

    return {
      tracked: false,
      box: null,
      confidence: Math.max(0, bestScore),
    };
  }

  get isActive(): boolean {
    return this.active;
  }

  clear(): void {
    this.template = null;
    this.active = false;
    this.lostCount = 0;
  }
}

export const MAX_TRACKED_BOXES = 4;

export interface TrackedOverlayCandidate {
  id: string;
  label: string;
  color: string;
  box: BoundingBox2D;
  confidence: number;
  isPrimary: boolean;
}

export interface MultiTrackUpdateResult {
  boxes: TrackedOverlayCandidate[];
  lostAll: boolean;
}

export interface TrackStartItem {
  id: string;
  label: string;
  color: string;
  box: BoundingBox2D;
  isPrimary: boolean;
}

interface MultiTrackSlot {
  id: string;
  label: string;
  color: string;
  isPrimary: boolean;
  lastBox: BoundingBox2D;
  lastConfidence: number;
  tracker: LocalPatchTracker;
}

/**
 * Rolling ring buffer of recent 64x64 grayscale frames captured while an AI request is in flight.
 * Lets MultiPatchTracker replay handheld camera motion between the moment a frame was snapped
 * and the moment Gemini returns bounding boxes several seconds later.
 */
export class RollingGrayBreadcrumbBuffer {
  private readonly maxFrames: number;
  private frames: Array<{ capturedAtMs: number; gray: Uint8Array }> = [];

  constructor(maxFrames: number = 24) {
    this.maxFrames = Math.max(2, maxFrames);
  }

  push(capturedAtMs: number, gray: Uint8Array): void {
    if (gray.length === 0) return;
    this.frames.push({ capturedAtMs, gray });
    if (this.frames.length > this.maxFrames) {
      this.frames.shift();
    }
  }

  getSince(afterMs: number): Uint8Array[] {
    return this.frames.filter((entry) => entry.capturedAtMs > afterMs).map((entry) => entry.gray);
  }

  clear(): void {
    this.frames = [];
  }
}

/**
 * Tracks up to 4 Gemini-spotted bounding boxes simultaneously against a shared
 * 64x64 grayscale frame so all interesting items stay boxed as the user moves.
 */
export class MultiPatchTracker {
  private readonly gridSize: number;
  private slots: MultiTrackSlot[] = [];
  private hadActiveSlots = false;

  constructor(gridSize: number = TRACKER_GRID_SIZE) {
    this.gridSize = gridSize;
  }

  startAll(refGray: Uint8Array, items: TrackStartItem[]): number {
    this.clear();
    for (const item of items.slice(0, MAX_TRACKED_BOXES)) {
      const tracker = new LocalPatchTracker(this.gridSize);
      if (tracker.start(refGray, item.box)) {
        this.slots.push({
          id: item.id,
          label: item.label,
          color: item.color,
          isPrimary: item.isPrimary,
          lastBox: item.box,
          lastConfidence: 1,
          tracker,
        });
      }
    }
    this.hadActiveSlots = this.slots.length > 0;
    return this.slots.length;
  }

  /**
   * Anchors boxes on the exact historical frame Gemini analyzed, then steps forward through
   * intermediate breadcrumb frames up to the live camera view so boxes appear at their
   * current live positions instead of flashing and dropping against a 3-5s-stale template.
   */
  startAndCatchUp(
    refGray: Uint8Array,
    items: TrackStartItem[],
    intermediateGrays: Uint8Array[]
  ): MultiTrackUpdateResult {
    const started = this.startAll(refGray, items);
    if (started === 0) {
      return { boxes: [], lostAll: items.length > 0 };
    }

    let latest: MultiTrackUpdateResult = {
      boxes: this.slots.map((slot) => ({
        id: slot.id,
        label: slot.label,
        color: slot.color,
        box: slot.lastBox,
        confidence: slot.lastConfidence,
        isPrimary: slot.isPrimary,
      })),
      lostAll: false,
    };

    for (const frameGray of intermediateGrays) {
      latest = this.updateAll(frameGray);
      if (latest.lostAll || latest.boxes.length === 0) {
        return { boxes: [], lostAll: true };
      }
    }

    return latest;
  }

  updateAll(currGray: Uint8Array): MultiTrackUpdateResult {
    if (this.slots.length === 0) {
      return { boxes: [], lostAll: false };
    }

    const surviving: MultiTrackSlot[] = [];
    const boxes: TrackedOverlayCandidate[] = [];

    for (const slot of this.slots) {
      const res = slot.tracker.update(currGray);
      if (res.tracked && res.box) {
        slot.lastBox = res.box;
        slot.lastConfidence = res.confidence;
        surviving.push(slot);
        boxes.push({
          id: slot.id,
          label: slot.label,
          color: slot.color,
          box: res.box,
          confidence: res.confidence,
          isPrimary: slot.isPrimary,
        });
      } else if (slot.tracker.isActive) {
        // Hold last known box calmly across brief autofocus or footstep blur frames.
        slot.lastConfidence = res.confidence;
        surviving.push(slot);
        boxes.push({
          id: slot.id,
          label: slot.label,
          color: slot.color,
          box: slot.lastBox,
          confidence: res.confidence,
          isPrimary: slot.isPrimary,
        });
      }
    }

    this.slots = surviving;
    if (this.slots.length === 0 && this.hadActiveSlots) {
      this.hadActiveSlots = false;
      return { boxes: [], lostAll: true };
    }

    return { boxes, lostAll: false };
  }

  get isActive(): boolean {
    return this.slots.length > 0;
  }

  get activeCount(): number {
    return this.slots.length;
  }

  clear(): void {
    for (const slot of this.slots) {
      slot.tracker.clear();
    }
    this.slots = [];
    this.hadActiveSlots = false;
  }
}
