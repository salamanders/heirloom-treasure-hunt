import type {
  CompletedFindSummary,
  Coordinates,
  HistorianResearchResult,
  HouseMembership,
  InFlightTreasureSummary,
  UserProfile,
} from '../types/treasure';
import { logClientError } from './clientLogger';
import { getActiveModelNames } from './firebase';
import {
  requestBrowserCoordinates,
  saveOrMergeHouseTreasure,
  type SaveTreasureResult,
} from './houseService';
import { filterSharpPhotoSet } from './treasureMerge';

export interface CapturedHuntPhoto {
  dataUrl: string;
  uploadedUrl?: string;
  sharpness: number;
  isDetail?: boolean;
  preferredHero?: boolean;
}

export type JobSettledOutcome =
  | { status: 'saved'; completedFind: CompletedFindSummary }
  | { status: 'error'; error: unknown };

export interface EnqueueTreasureResearchInput {
  user: UserProfile;
  house: HouseMembership;
  workingTitle: string;
  visualSummary: string;
  preliminarySummary: string;
  matchedExistingTreasureId: string | null;
  initialPhoto?: CapturedHuntPhoto;
  initialPhotos?: CapturedHuntPhoto[];
  needsCloserLook?: boolean;
  photoOnly?: boolean;
  fromPhotoUpload?: boolean;
  onJobSettled?: (outcome: JobSettledOutcome) => void;
}

export interface BackgroundResearchQueueDeps {
  maxConcurrency?: number;
  recentDedupeGraceMs?: number;
  closerWaitMs?: number;
  now?: () => number;
  researchFn?: (params: {
    photoDataUrls: string[];
    workingTitle: string;
    preliminarySummary: string;
  }) => Promise<HistorianResearchResult>;
  checkQuotaFn?: (houseId: string) => Promise<void>;
  getCoordsFn?: () => Promise<Coordinates>;
  saveFn?: (params: {
    user: UserProfile;
    house: HouseMembership;
    coords: Coordinates | null;
    matchedExistingTreasureId: string | null;
    research: HistorianResearchResult;
    photos: CapturedHuntPhoto[];
    photoOnly?: boolean;
    fromPhotoUpload?: boolean;
  }) => Promise<SaveTreasureResult>;
  onTreasureSaved?: (result: {
    jobId: string;
    completedFind: CompletedFindSummary;
  }) => void;
  onJobError?: (info: { jobId: string; workingTitle: string; error: unknown }) => void;
}

interface ResearchJobState {
  jobId: string;
  user: UserProfile;
  house: HouseMembership;
  workingTitle: string;
  visualSummary: string;
  preliminarySummary: string;
  matchedExistingTreasureId: string | null;
  photos: CapturedHuntPhoto[];
  photoOnly: boolean;
  fromPhotoUpload: boolean;
  settledListeners: Array<(outcome: JobSettledOutcome) => void>;
  revision: number;
  queuedRevision: number;
  runningRevision: number;
  savedTreasureId: string | null;
  completedAtMs: number | null;
  failed: boolean;
  delayTimer: ReturnType<typeof setTimeout> | null;
}

const PHOTO_ONLY_PLACEHOLDER_RESEARCH: HistorianResearchResult = {
  title: '',
  eraGuess: '',
  visualSummary: '',
  authenticityStatus: 'Needs More Clues',
  ageAndAuthenticityScore: 0,
  conversationSparkScore: 0,
  historicalStoryScore: 0,
  coolnessScore: 0,
  historicalStory: '',
  groundingSources: [],
};

/**
 * Runs deep historical research (Stage 3 Gemini + Google Search Grounding + Storage/Firestore save)
 * asynchronously in the background so the live camera hunt never blocks or freezes.
 *
 * - For sharper overview photos of an already-saved item (`photoOnly: true`): skips Stage 3 and quota
 *   completely and saves only the new photo.
 * - Attaching a follow-up underside/clue or clearer overview photo bumps `revision` and re-runs the
 *   photo cluster in one Stage 3 call, automatically honoring `bestHeroPhotoIndex` for the cover photo.
 * - Remembers uploaded Storage URLs per photo across revisions so already-uploaded photos are never
 *   re-uploaded or duplicated.
 */
export class BackgroundResearchQueue {
  private readonly maxConcurrency: number;
  private readonly recentDedupeGraceMs: number;
  private readonly closerWaitMs: number;
  private readonly now: () => number;
  private readonly researchFn: NonNullable<BackgroundResearchQueueDeps['researchFn']>;
  private readonly checkQuotaFn?: BackgroundResearchQueueDeps['checkQuotaFn'];
  private readonly getCoordsFn: NonNullable<BackgroundResearchQueueDeps['getCoordsFn']>;
  private readonly saveFn: NonNullable<BackgroundResearchQueueDeps['saveFn']>;
  private readonly onTreasureSaved?: BackgroundResearchQueueDeps['onTreasureSaved'];
  private readonly onJobError?: BackgroundResearchQueueDeps['onJobError'];

  private readonly jobs = new Map<string, ResearchJobState>();
  private readonly pendingQueue: Array<{ jobId: string; revision: number }> = [];
  private activeWorkers = 0;
  private nextSeq = 1;
  private wakeLockWanted = false;
  private wakeLockSentinel: WakeLockSentinel | null = null;
  private wakeLockRequesting = false;
  private visibilityListenerBound = false;
  private readonly handleVisibilityChange = () => {
    if (
      this.wakeLockWanted &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible'
    ) {
      void this.acquireWakeLock();
    }
  };

  constructor(deps: BackgroundResearchQueueDeps) {
    this.maxConcurrency = Math.max(1, deps.maxConcurrency ?? 2);
    this.recentDedupeGraceMs = deps.recentDedupeGraceMs ?? 25_000;
    this.closerWaitMs = Math.max(0, deps.closerWaitMs ?? 0);
    this.now = deps.now ?? (() => Date.now());
    this.researchFn =
      deps.researchFn ??
      (async (params) => {
        const { researchStoryWithGemini } = await import('./aiCascade');
        return researchStoryWithGemini(params);
      });
    this.checkQuotaFn = deps.checkQuotaFn;
    this.getCoordsFn = deps.getCoordsFn ?? requestBrowserCoordinates;
    this.saveFn = deps.saveFn ?? saveOrMergeHouseTreasure;
    this.onTreasureSaved = deps.onTreasureSaved;
    this.onJobError = deps.onJobError;
  }

  private async acquireWakeLock(): Promise<void> {
    if (
      !this.wakeLockWanted ||
      this.wakeLockSentinel ||
      this.wakeLockRequesting ||
      typeof navigator === 'undefined' ||
      !('wakeLock' in navigator) ||
      (typeof document !== 'undefined' && document.visibilityState !== 'visible')
    ) {
      return;
    }
    this.wakeLockRequesting = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!this.wakeLockWanted) {
        await lock.release().catch(() => {});
        return;
      }
      this.wakeLockSentinel = lock;
      lock.addEventListener('release', () => {
        if (this.wakeLockSentinel === lock) {
          this.wakeLockSentinel = null;
        }
      });
    } catch {
      // Ignore if wake lock is unsupported or declined by battery saver.
    } finally {
      this.wakeLockRequesting = false;
    }
  }

  private syncWakeLock(): void {
    const needed = this.activeWorkers > 0 || this.pendingQueue.length > 0;
    this.wakeLockWanted = needed;
    if (needed) {
      if (!this.visibilityListenerBound && typeof document !== 'undefined') {
        this.visibilityListenerBound = true;
        document.addEventListener('visibilitychange', this.handleVisibilityChange);
      }
      void this.acquireWakeLock();
      return;
    }
    if (this.visibilityListenerBound && typeof document !== 'undefined') {
      this.visibilityListenerBound = false;
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    const current = this.wakeLockSentinel;
    this.wakeLockSentinel = null;
    if (current) {
      void current.release().catch(() => {});
    }
  }

  enqueue(input: EnqueueTreasureResearchInput): string {
    this.pruneExpiredCompleted();

    const incomingPhotos = (
      input.initialPhotos && input.initialPhotos.length > 0
        ? input.initialPhotos
        : input.initialPhoto
          ? [input.initialPhoto]
          : []
    ).filter((p) => Boolean(p.dataUrl));

    // If matchedExistingTreasureId points to an already in-flight job, attach photo(s) instead of duplicating.
    if (input.matchedExistingTreasureId && this.jobs.has(input.matchedExistingTreasureId)) {
      const existingJob = this.jobs.get(input.matchedExistingTreasureId)!;
      if (input.onJobSettled) {
        existingJob.settledListeners.push(input.onJobSettled);
      }
      if (input.fromPhotoUpload) {
        existingJob.fromPhotoUpload = true;
      }
      const sharpestSoFar = existingJob.photos.reduce(
        (max, p) => Math.max(max, p.sharpness),
        0
      );
      for (const candidate of incomingPhotos) {
        if (
          input.fromPhotoUpload ||
          candidate.isDetail ||
          candidate.sharpness > sharpestSoFar + 4
        ) {
          this.attachCloseUpPhoto(existingJob.jobId, candidate);
        }
      }
      return existingJob.jobId;
    }

    const jobId = `pending_${this.now()}_${this.nextSeq++}`;
    const photoOnly = input.photoOnly === true && Boolean(input.matchedExistingTreasureId);
    const job: ResearchJobState = {
      jobId,
      user: input.user,
      house: input.house,
      workingTitle: input.workingTitle,
      visualSummary: input.visualSummary || input.workingTitle,
      preliminarySummary: input.preliminarySummary || input.visualSummary || input.workingTitle,
      matchedExistingTreasureId: input.matchedExistingTreasureId,
      photos: incomingPhotos,
      photoOnly,
      fromPhotoUpload: input.fromPhotoUpload === true,
      settledListeners: input.onJobSettled ? [input.onJobSettled] : [],
      revision: 1,
      queuedRevision: 0,
      runningRevision: 0,
      savedTreasureId: null,
      completedAtMs: null,
      failed: false,
      delayTimer: null,
    };

    this.jobs.set(jobId, job);

    if (!photoOnly && input.needsCloserLook && this.closerWaitMs > 0) {
      job.delayTimer = setTimeout(() => {
        job.delayTimer = null;
        if (this.jobs.has(jobId) && job.revision === 1 && job.queuedRevision < 1) {
          this.scheduleRevision(jobId, 1);
        }
      }, this.closerWaitMs);
    } else {
      this.scheduleRevision(jobId, 1);
    }
    return jobId;
  }

  /**
   * Immediately schedules a job waiting in its close-up grace window (e.g., user panned away early).
   */
  flushPendingJob(jobId: string | null | undefined): void {
    if (!jobId) return;
    const job = this.jobs.get(jobId);
    if (!job || !job.delayTimer) return;
    clearTimeout(job.delayTimer);
    job.delayTimer = null;
    if (job.queuedRevision < job.revision && job.runningRevision < job.revision) {
      this.scheduleRevision(jobId, job.revision);
    }
  }

  /**
   * Attaches a follow-up photo (either a close-up detail/underside stamp with `isDetail: true`,
   * or a closer/clearer full-item portrait with `isDetail: false`) to an in-flight or recently
   * completed tag job without creating a second treasure entry.
   */
  attachCloseUpPhoto(jobId: string, photo: CapturedHuntPhoto): boolean {
    const job = this.jobs.get(jobId);
    if (!job || !photo.dataUrl) {
      return false;
    }

    if (job.delayTimer) {
      clearTimeout(job.delayTimer);
      job.delayTimer = null;
    }

    job.photos = [
      ...job.photos,
      {
        dataUrl: photo.dataUrl,
        ...(photo.uploadedUrl ? { uploadedUrl: photo.uploadedUrl } : {}),
        sharpness: photo.sharpness,
        isDetail: photo.isDetail ?? true,
        ...(photo.preferredHero ? { preferredHero: true } : {}),
      },
    ];
    // Re-run Stage 3 research on the expanded photo cluster so AI reads new clues & picks the best hero.
    job.photoOnly = false;
    job.completedAtMs = null;
    job.failed = false;
    if (job.savedTreasureId) {
      job.matchedExistingTreasureId = job.savedTreasureId;
    }

    const nextRev = job.revision + 1;
    job.revision = nextRev;
    this.scheduleRevision(jobId, nextRev);
    return true;
  }

  hasJob(jobId: string): boolean {
    return this.jobs.has(jobId);
  }

  getSavedTreasureId(jobId: string | null | undefined): string | null {
    if (!jobId) return null;
    return this.jobs.get(jobId)?.savedTreasureId ?? null;
  }

  isActivelyRunningJobId(id: string | null | undefined): boolean {
    if (!id) return false;
    const job = this.jobs.get(id);
    return Boolean(job && !job.failed && job.completedAtMs === null);
  }

  isInFlightJobId(id: string | null | undefined): boolean {
    if (!id) return false;
    const job = this.jobs.get(id);
    if (!job || job.failed) return false;
    if (job.completedAtMs === null) return true;
    return this.now() - job.completedAtMs <= this.recentDedupeGraceMs;
  }

  getInFlightCatalog(): InFlightTreasureSummary[] {
    this.pruneExpiredCompleted();
    const out: InFlightTreasureSummary[] = [];
    for (const job of this.jobs.values()) {
      if (job.failed) continue;
      if (
        job.completedAtMs === null ||
        this.now() - job.completedAtMs <= this.recentDedupeGraceMs
      ) {
        out.push({
          id: job.savedTreasureId ?? job.jobId,
          title: job.workingTitle,
          visualSummary: job.visualSummary,
        });
        if (job.savedTreasureId && job.savedTreasureId !== job.jobId) {
          out.push({
            id: job.jobId,
            title: job.workingTitle,
            visualSummary: job.visualSummary,
          });
        }
      }
    }
    return out;
  }

  forgetTreasure(idOrJobId: string): void {
    if (!idOrJobId) return;
    for (const [jobId, job] of this.jobs.entries()) {
      if (
        jobId === idOrJobId ||
        job.savedTreasureId === idOrJobId ||
        job.matchedExistingTreasureId === idOrJobId
      ) {
        if (job.delayTimer) {
          clearTimeout(job.delayTimer);
          job.delayTimer = null;
        }
        job.revision += 1;
        this.jobs.delete(jobId);
      }
    }
  }

  private pruneExpiredCompleted(): void {
    const t = this.now();
    for (const [id, job] of this.jobs.entries()) {
      if (job.completedAtMs !== null && t - job.completedAtMs > 180_000) {
        if (job.delayTimer) {
          clearTimeout(job.delayTimer);
          job.delayTimer = null;
        }
        this.jobs.delete(id);
      }
    }
  }

  private scheduleRevision(jobId: string, revision: number): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.queuedRevision = revision;

    const existingQueueIdx = this.pendingQueue.findIndex((entry) => entry.jobId === jobId);
    if (existingQueueIdx >= 0) {
      this.pendingQueue[existingQueueIdx].revision = revision;
    } else {
      this.pendingQueue.push({ jobId, revision });
    }
    this.pump();
  }

  private pump(): void {
    while (this.activeWorkers < this.maxConcurrency && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift()!;
      const job = this.jobs.get(next.jobId);
      if (!job || next.revision !== job.revision) {
        continue;
      }
      this.activeWorkers += 1;
      void this.executeRevision(job, next.revision).finally(() => {
        this.activeWorkers = Math.max(0, this.activeWorkers - 1);
        this.pump();
      });
    }
    this.syncWakeLock();
  }

  private rememberUploadedUrls(
    job: ResearchJobState,
    uploadedUrlByDataUrl?: Record<string, string>
  ): void {
    if (!uploadedUrlByDataUrl) return;
    job.photos = job.photos.map((photo) => {
      const remembered = uploadedUrlByDataUrl[photo.dataUrl];
      return remembered ? { ...photo, uploadedUrl: remembered } : photo;
    });
  }

  private notifySettled(job: ResearchJobState, outcome: JobSettledOutcome): void {
    if (job.settledListeners.length === 0) return;
    const listeners = [...job.settledListeners];
    for (const listener of listeners) {
      listener(outcome);
    }
  }

  private async executeRevision(job: ResearchJobState, myRevision: number): Promise<void> {
    job.runningRevision = myRevision;
    const isPhotoOnly = job.photoOnly && Boolean(job.savedTreasureId ?? job.matchedExistingTreasureId);
    const filterOpts = job.fromPhotoUpload ? { keepAllUploaded: true } : undefined;
    const crispPhotos = isPhotoOnly
      ? job.photos.filter((p) => Boolean(p.dataUrl) && !p.uploadedUrl)
      : filterSharpPhotoSet(
          job.photos.filter((p) => Boolean(p.dataUrl)),
          filterOpts
        ).kept;

    if (crispPhotos.length === 0) {
      job.completedAtMs = this.now();
      return;
    }

    try {
      let research: HistorianResearchResult;
      if (isPhotoOnly) {
        research = {
          ...PHOTO_ONLY_PLACEHOLDER_RESEARCH,
          title: job.workingTitle,
          visualSummary: job.visualSummary,
        };
      } else {
        if (this.checkQuotaFn) {
          await this.checkQuotaFn(job.house.houseId);
          if (job.revision !== myRevision || !this.jobs.has(job.jobId)) {
            return;
          }
        }
        research = await this.researchFn({
          photoDataUrls: crispPhotos.map((p) => p.dataUrl),
          workingTitle: job.workingTitle,
          preliminarySummary: job.preliminarySummary,
        });
      }

      // Superseded by a newer revision or forgotten while researching.
      if (job.revision !== myRevision || !this.jobs.has(job.jobId)) {
        return;
      }

      const coords = job.fromPhotoUpload ? null : await this.getCoordsFn();
      if (job.revision !== myRevision || !this.jobs.has(job.jobId)) {
        return;
      }

      const heroIdx = research.bestHeroPhotoIndex;
      const hasValidChosenHero =
        !isPhotoOnly &&
        heroIdx !== undefined &&
        heroIdx >= 0 &&
        heroIdx < crispPhotos.length &&
        !crispPhotos[heroIdx].isDetail;

      const photosForSave: CapturedHuntPhoto[] = hasValidChosenHero
        ? crispPhotos.map((photo, idx) => ({
            ...photo,
            preferredHero: idx === heroIdx,
          }))
        : crispPhotos;

      const targetMatchId = job.savedTreasureId ?? job.matchedExistingTreasureId;
      const saved = await this.saveFn({
        user: job.user,
        house: job.house,
        coords,
        matchedExistingTreasureId: targetMatchId,
        research,
        photos: photosForSave,
        ...(isPhotoOnly ? { photoOnly: true } : {}),
        ...(job.fromPhotoUpload ? { fromPhotoUpload: true } : {}),
      });

      this.rememberUploadedUrls(job, saved.uploadedUrlByDataUrl);

      if (job.revision !== myRevision || !this.jobs.has(job.jobId)) {
        return;
      }

      if (saved.skippedDeleted) {
        job.completedAtMs = this.now();
        this.notifySettled(job, {
          status: 'error',
          error: new Error('That item was removed from the family list.'),
        });
        return;
      }

      job.savedTreasureId = saved.treasureId;
      job.matchedExistingTreasureId = saved.treasureId;
      job.completedAtMs = this.now();

      const completedFind: CompletedFindSummary = {
        id: saved.treasureId,
        title: saved.title,
        coolnessScore: saved.coolnessScore,
        merged: saved.merged,
      };

      this.onTreasureSaved?.({
        jobId: job.jobId,
        completedFind,
      });
      this.notifySettled(job, { status: 'saved', completedFind });
    } catch (err) {
      if (job.revision !== myRevision || !this.jobs.has(job.jobId)) {
        return;
      }
      job.failed = true;
      job.completedAtMs = this.now();
      logClientError('backgroundResearchQueue', err, {
        houseId: job.house.houseId,
        workingTitle: job.workingTitle,
        model: isPhotoOnly ? 'photo-only' : getActiveModelNames().stage3Historian,
        photoCount: crispPhotos.length,
      });
      this.onJobError?.({
        jobId: job.jobId,
        workingTitle: job.workingTitle,
        error: err,
      });
      this.notifySettled(job, { status: 'error', error: err });
    }
  }
}
