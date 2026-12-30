import { httpsCallable } from 'firebase/functions';
import { getLiveFirebaseServices } from './firebase';

type DiagnosticLevel = 'error' | 'warn';

interface DiagnosticEvent {
  level: DiagnosticLevel;
  context: string;
  message: string;
  code?: string;
  repeatCount?: number;
  extra?: Record<string, unknown>;
  clientTime: string;
}

interface DiagnosticBatchPayload {
  events: DiagnosticEvent[];
  env: {
    ua: string;
    screen: string;
    online: boolean;
  };
}

interface DiagnosticBatcherOptions {
  dedupeWindowMs?: number;
  debounceMs?: number;
  maxEventsPerBatch?: number;
  maxBatchesPerWindow?: number;
  rateWindowMs?: number;
  maxBatchesPerSession?: number;
  now?: () => number;
  send: (payload: DiagnosticBatchPayload) => Promise<void> | void;
  getEnv?: () => DiagnosticBatchPayload['env'];
}

interface FingerprintEntry {
  lastSentAt: number;
  suppressedCount: number;
}

function defaultEnv(): DiagnosticBatchPayload['env'] {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { ua: '', screen: '', online: true };
  }
  return {
    ua: (navigator.userAgent || '').slice(0, 240),
    screen: `${window.innerWidth}x${window.innerHeight}`,
    online: navigator.onLine,
  };
}

class DiagnosticBatcher {
  private readonly dedupeWindowMs: number;
  private readonly debounceMs: number;
  private readonly maxEventsPerBatch: number;
  private readonly maxBatchesPerWindow: number;
  private readonly rateWindowMs: number;
  private readonly maxBatchesPerSession: number;
  private readonly now: () => number;
  private readonly send: DiagnosticBatcherOptions['send'];
  private readonly getEnv: () => DiagnosticBatchPayload['env'];

  private readonly fingerprints = new Map<string, FingerprintEntry>();
  private queue: DiagnosticEvent[] = [];
  private sentBatchTimes: number[] = [];
  private sessionBatchCount = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: DiagnosticBatcherOptions) {
    this.dedupeWindowMs = options.dedupeWindowMs ?? 60_000;
    this.debounceMs = options.debounceMs ?? 2_000;
    this.maxEventsPerBatch = options.maxEventsPerBatch ?? 10;
    this.maxBatchesPerWindow = options.maxBatchesPerWindow ?? 4;
    this.rateWindowMs = options.rateWindowMs ?? 60_000;
    this.maxBatchesPerSession = options.maxBatchesPerSession ?? 25;
    this.now = options.now ?? (() => Date.now());
    this.send = options.send;
    this.getEnv = options.getEnv ?? defaultEnv;
  }

  record(
    level: DiagnosticLevel,
    context: string,
    message: string,
    code?: string,
    extra?: Record<string, unknown>
  ): boolean {
    const t = this.now();
    const safeContext = context.slice(0, 100);
    const safeMessage = message.slice(0, 500);
    const safeCode = code ? code.slice(0, 80) : undefined;
    const fp = `${level}:${safeContext}:${safeCode || safeMessage.slice(0, 80)}`;

    const existing = this.fingerprints.get(fp);
    if (existing && t - existing.lastSentAt < this.dedupeWindowMs) {
      existing.suppressedCount += 1;
      return false;
    }

    const repeatCount = existing && existing.suppressedCount > 0 ? existing.suppressedCount : undefined;
    this.fingerprints.set(fp, { lastSentAt: t, suppressedCount: 0 });

    if (this.queue.length >= this.maxEventsPerBatch) {
      // Drop oldest low-priority warn if full, keeping errors.
      const warnIdx = this.queue.findIndex((e) => e.level === 'warn');
      if (warnIdx >= 0 && level === 'error') {
        this.queue.splice(warnIdx, 1);
      } else {
        return false;
      }
    }

    this.queue.push({
      level,
      context: safeContext,
      message: safeMessage,
      ...(safeCode ? { code: safeCode } : {}),
      ...(repeatCount ? { repeatCount } : {}),
      ...(extra ? { extra } : {}),
      clientTime: new Date(t).toISOString(),
    });

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flush();
      }, this.debounceMs);
    }
    return true;
  }

  flush(): boolean {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.queue.length === 0) return false;

    const t = this.now();
    this.sentBatchTimes = this.sentBatchTimes.filter((ts) => t - ts < this.rateWindowMs);
    if (
      this.sessionBatchCount >= this.maxBatchesPerSession ||
      this.sentBatchTimes.length >= this.maxBatchesPerWindow
    ) {
      // Rate cap reached; drop queued events silently so we never flood Cloud Functions.
      this.queue = [];
      return false;
    }

    const events = this.queue.slice(0, this.maxEventsPerBatch);
    this.queue = [];
    this.sentBatchTimes.push(t);
    this.sessionBatchCount += 1;

    try {
      const result = this.send({ events, env: this.getEnv() });
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch(() => {});
      }
    } catch {
      // Never let diagnostics break the app.
    }
    return true;
  }

  dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }
}

let sharedBatcher: DiagnosticBatcher | null = null;
let visibilityBound = false;

function getBatcher(): DiagnosticBatcher {
  if (!sharedBatcher) {
    sharedBatcher = new DiagnosticBatcher({
      send: async (payload) => {
        if (import.meta.env.MODE === 'test') return;
        const services = getLiveFirebaseServices();
        if (!services) return;
        const fn = httpsCallable<DiagnosticBatchPayload, { logged: boolean }>(
          services.functions,
          'reportClientDiagnostic'
        );
        await fn(payload);
      },
    });
  }

  if (!visibilityBound && typeof document !== 'undefined') {
    visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        sharedBatcher?.flush();
      }
    });
  }
  return sharedBatcher;
}

function extractErrorDetails(err: unknown): { message: string; code?: string } {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return {
      message: err.message || err.name,
      code: typeof code === 'string' ? code : err.name,
    };
  }
  if (err && typeof err === 'object') {
    const obj = err as { message?: unknown; code?: unknown };
    return {
      message: typeof obj.message === 'string' ? obj.message : JSON.stringify(err).slice(0, 300),
      code: typeof obj.code === 'string' || typeof obj.code === 'number' ? String(obj.code) : undefined,
    };
  }
  return { message: String(err ?? 'Unknown error') };
}

export function logClientError(
  context: string,
  err: unknown,
  extra?: Record<string, unknown>
): void {
  const { message, code } = extractErrorDetails(err);
  console.error(`[${context}]`, code ?? '', message, extra ?? '');
  getBatcher().record('error', context, message, code, extra);
}

export function logClientWarn(
  context: string,
  message: string,
  extra?: Record<string, unknown>
): void {
  console.warn(`[${context}]`, message, extra ?? '');
  getBatcher().record('warn', context, message, undefined, extra);
}
