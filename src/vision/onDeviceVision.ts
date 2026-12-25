import type { ImageEmbedder } from '@mediapipe/tasks-vision';
import { logClientWarn } from '../services/clientLogger';

// Verified HTTP 200 with Access-Control-Allow-Origin: * on Dec 24, 2026.
export const MEDIAPIPE_WASM_BASE =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
export const MOBILENET_EMBEDDER_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_small/float32/1/mobilenet_v3_small.tflite';

export const MIN_VISUAL_DETAIL_SCORE = 5.0;

const EMBEDDER_INIT_TIMEOUT_MS = 10_000;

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
