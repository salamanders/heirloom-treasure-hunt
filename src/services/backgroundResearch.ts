import type {
  CompletedFindSummary,
  Coordinates,
  HistorianResearchResult,
  HouseMembership,
  InFlightItemSummary,
  UserProfile,
} from '../types/history';
import { logClientError } from './clientLogger';
import { getActiveModelNames } from './firebase';
import {
  requestBrowserCoordinates,
  saveOrMergeHouseItem,
  type SaveItemResult,
} from './houseService';
import { filterSharpPhotoSet } from './historyMerge';

export interface CapturedScanPhoto {
  dataUrl: string;
  uploadedUrl?: string;
  sharpness: number;
  isDetail?: boolean;
  preferredHero?: boolean;
}

export type JobSettledOutcome =
  | { status: 'saved'; completedFind: CompletedFindSummary }
  | { status: 'error'; error: unknown };

export interface EnqueueHistoryResearchInput {
  user: UserProfile;
  house: HouseMembership;
  workingTitle: string;
  visualSummary: string;
  preliminarySummary: string;
  matchedExistingItemId: string | null;
  initialPhoto?: CapturedScanPhoto;
  initialPhotos?: CapturedScanPhoto[];
  needsCloserLook?: boolean;
  photoOnly?: boolean;
  fromPhotoUpload?: boolean;
  replaceExistingHero?: boolean;
  onJobSettled?: (outcome: JobSettledOutcome) => void;
}

export interface AttachCloseUpOptions {
  replacePreviousOverview?: boolean;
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
    matchedExistingItemId: string | null;
    research: HistorianResearchResult;
    photos: CapturedScanPhoto[];
    photoOnly?: boolean;
    fromPhotoUpload?: boolean;
    aiCurated?: boolean;
    replaceExistingHero?: boolean;
  }) => Promise<SaveItemResult>;
  onItemSaved?: (result: {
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
  matchedExistingItemId: string | null;
  createdByThisJob: boolean;
  photos: CapturedScanPhoto[];
  photoOnly: boolean;
  fromPhotoUpload: boolean;
  replaceExistingHero: boolean;
  settledListeners: Array<(outcome: JobSettledOutcome) => void>;
  revision: number;
  queuedRevision: number;
  runningRevision: number;
  savedItemId: string | null;
  completedAtMs: number | null;
  failed: boolean;
  delayTimer: ReturnType<typeof setTimeout> | null;
}

const MIN_CAMERA_CANDIDATE_SHARPNESS = 25;

const PHOTO_ONLY_PLACEHOLDER_RESEARCH: HistorianResearchResult = {
  title: '',
  eraGuess: '',
  visualSummary: '',
  authenticityStatus: 'Needs More Clues',
  ageAndAuthenticityScore: 0,
  conversationSparkScore: 0,
  historicalStoryScore: 0,
  historyScore: 0,
  historicalStory: '',
  groundingSources: [],
};

/**
 * Runs deep historical research (Stage 3 Gemini + Google Search Grounding + Storage/Firestore save)
 * asynchronously in the background so the live camera scan never blocks or freezes.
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
  private readonly onItemSaved?: BackgroundResearchQueueDeps['onItemSaved'];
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
    this.saveFn = deps.saveFn ?? saveOrMergeHouseItem;
    this.onItemSaved = deps.onItemSaved;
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

  enqueue(input: EnqueueHistoryResearchInput): string {
    this.pruneExpiredCompleted();

    const incomingPhotos = (
      input.initialPhotos && input.initialPhotos.length > 0
        ? input.initialPhotos
        : input.initialPhoto
          ? [input.initialPhoto]
          : []
    ).filter((p) => Boolean(p.dataUrl));

    // If matchedExistingItemId points to an already in-flight job, attach photo(s) instead of duplicating.
    if (input.matchedExistingItemId && this.jobs.has(input.matchedExistingItemId)) {
      const existingJob = this.jobs.get(input.matchedExistingItemId)!;
      if (input.onJobSettled) {
        existingJob.settledListeners.push(input.onJobSettled);
      }
      if (input.fromPhotoUpload) {
        existingJob.fromPhotoUpload = true;
      }
      if (input.replaceExistingHero) {
        existingJob.replaceExistingHero = true;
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
          this.attachCloseUpPhoto(existingJob.jobId, candidate, {
            replacePreviousOverview: Boolean(input.replaceExistingHero && !candidate.isDetail),
          });
        }
      }
      return existingJob.jobId;
    }

    const jobId = `pending_${this.now()}_${this.nextSeq++}`;
    const photoOnly = input.photoOnly === true && Boolean(input.matchedExistingItemId);
    const job: ResearchJobState = {
      jobId,
      user: input.user,
      house: input.house,
      workingTitle: input.workingTitle,
      visualSummary: input.visualSummary || input.workingTitle,
      preliminarySummary: input.preliminarySummary || input.visualSummary || input.workingTitle,
      matchedExistingItemId: input.matchedExistingItemId,
      createdByThisJob: !input.matchedExistingItemId,
      photos: incomingPhotos,
      photoOnly,
      fromPhotoUpload: input.fromPhotoUpload === true,
      replaceExistingHero: input.replaceExistingHero === true,
      settledListeners: input.onJobSettled ? [input.onJobSettled] : [],
      revision: 1,
      queuedRevision: 0,
      runningRevision: 0,
      savedItemId: null,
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
   * completed tag job without creating a second history entry.
   */
  attachCloseUpPhoto(
    jobId: string,
    photo: CapturedScanPhoto,
    options?: AttachCloseUpOptions
  ): boolean {
    const job = this.jobs.get(jobId);
    if (!job || !photo.dataUrl) {
      return false;
    }

    if (job.delayTimer) {
      clearTimeout(job.delayTimer);
      job.delayTimer = null;
    }

    const isDetail = photo.isDetail ?? true;
    const replacePreviousOverview = options?.replacePreviousOverview === true && !isDetail;
    const incomingEntry: CapturedScanPhoto = {
      dataUrl: photo.dataUrl,
      ...(photo.uploadedUrl ? { uploadedUrl: photo.uploadedUrl } : {}),
      sharpness: photo.sharpness,
      isDetail,
      ...(photo.preferredHero ? { preferredHero: true } : {}),
    };

    if (replacePreviousOverview) {
      const keptDetails = job.photos.filter((p) => p.isDetail === true);
      job.photos = [incomingEntry, ...keptDetails];
      job.replaceExistingHero = true;
    } else {
      job.photos = [...job.photos, incomingEntry];
    }

    // Re-run Stage 3 research on the expanded photo cluster so AI reads new clues & picks the best hero.
    job.photoOnly = false;
    job.completedAtMs = null;
    job.failed = false;
    if (job.savedItemId) {
      job.matchedExistingItemId = job.savedItemId;
    }

    const nextRev = job.revision + 1;
    job.revision = nextRev;
    this.scheduleRevision(jobId, nextRev);
    return true;
  }

  hasJob(jobId: string): boolean {
    return this.jobs.has(jobId);
  }

  getSavedItemId(jobId: string | null | undefined): string | null {
    if (!jobId) return null;
    return this.jobs.get(jobId)?.savedItemId ?? null;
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

  getInFlightCatalog(): InFlightItemSummary[] {
    this.pruneExpiredCompleted();
    const out: InFlightItemSummary[] = [];
    for (const job of this.jobs.values()) {
      if (job.failed) continue;
      if (
        job.completedAtMs === null ||
        this.now() - job.completedAtMs <= this.recentDedupeGraceMs
      ) {
        out.push({
          id: job.savedItemId ?? job.jobId,
          title: job.workingTitle,
          visualSummary: job.visualSummary,
        });
        if (job.savedItemId && job.savedItemId !== job.jobId) {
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

  forgetItem(idOrJobId: string): void {
    if (!idOrJobId) return;
    for (const [jobId, job] of this.jobs.entries()) {
      if (
        jobId === idOrJobId ||
        job.savedItemId === idOrJobId ||
        job.matchedExistingItemId === idOrJobId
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
    uploadedUrlByDataUrl?: Record<string, string>,
    keptDataUrls?: ReadonlySet<string>
  ): void {
    if (!uploadedUrlByDataUrl && !keptDataUrls) return;
    job.photos = job.photos.map((photo) => {
      if (keptDataUrls && !keptDataUrls.has(photo.dataUrl)) {
        if (!photo.uploadedUrl) return photo;
        const rest = { ...photo };
        delete rest.uploadedUrl;
        return rest;
      }
      const remembered = uploadedUrlByDataUrl?.[photo.dataUrl];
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

  private selectStage3CandidatePhotos(job: ResearchJobState): CapturedScanPhoto[] {
    const nonEmpty = job.photos.filter((p) => Boolean(p.dataUrl));
    if (nonEmpty.length === 0 || job.fromPhotoUpload) {
      return nonEmpty;
    }
    const readable = nonEmpty.filter((p) => p.sharpness >= MIN_CAMERA_CANDIDATE_SHARPNESS);
    if (readable.length > 0) {
      return readable;
    }
    const sharpestFallback = [...nonEmpty].sort((a, b) => b.sharpness - a.sharpness)[0];
    return sharpestFallback ? [sharpestFallback] : [];
  }

  private async executeRevision(job: ResearchJobState, myRevision: number): Promise<void> {
    job.runningRevision = myRevision;
    const isPhotoOnly = job.photoOnly && Boolean(job.savedItemId ?? job.matchedExistingItemId);
    const candidatePhotos = isPhotoOnly
      ? job.photos.filter((p) => Boolean(p.dataUrl) && !p.uploadedUrl)
      : this.selectStage3CandidatePhotos(job);

    if (candidatePhotos.length === 0) {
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
          photoDataUrls: candidatePhotos.map((p) => p.dataUrl),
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
        heroIdx < candidatePhotos.length &&
        !candidatePhotos[heroIdx].isDetail;

      const photosWithHero: CapturedScanPhoto[] = hasValidChosenHero
        ? candidatePhotos.map((photo, idx) => ({
            ...photo,
            preferredHero: idx === heroIdx,
          }))
        : candidatePhotos;

      const aiCuratedIndices =
        !isPhotoOnly &&
        Array.isArray(research.keepPhotoIndices) &&
        research.keepPhotoIndices.length > 0
          ? new Set(
              research.keepPhotoIndices.filter(
                (idx) => Number.isInteger(idx) && idx >= 0 && idx < photosWithHero.length
              )
            )
          : null;
      if (aiCuratedIndices && hasValidChosenHero && heroIdx !== undefined) {
        aiCuratedIndices.add(heroIdx);
      }

      const aiCurated = Boolean(aiCuratedIndices && aiCuratedIndices.size > 0);
      const poolBeforeCap = aiCurated
        ? photosWithHero.filter((_, idx) => aiCuratedIndices!.has(idx))
        : photosWithHero;

      const filterOpts =
        job.fromPhotoUpload || aiCurated
          ? {
              ...(job.fromPhotoUpload ? { keepAllUploaded: true } : {}),
              ...(aiCurated ? { aiCurated: true } : {}),
            }
          : undefined;

      const photosForSave = isPhotoOnly
        ? photosWithHero
        : filterSharpPhotoSet(poolBeforeCap, filterOpts).kept;

      if (photosForSave.length === 0) {
        job.completedAtMs = this.now();
        return;
      }

      const keptDataUrls = new Set(photosForSave.map((p) => p.dataUrl));
      const droppedPreviouslyUploadedOverview = job.photos.some(
        (p) => Boolean(p.uploadedUrl) && !p.isDetail && !keptDataUrls.has(p.dataUrl)
      );
      const shouldReplaceExistingHero =
        job.replaceExistingHero || (job.createdByThisJob && droppedPreviouslyUploadedOverview);

      const targetMatchId = job.savedItemId ?? job.matchedExistingItemId;
      const saved = await this.saveFn({
        user: job.user,
        house: job.house,
        coords,
        matchedExistingItemId: targetMatchId,
        research,
        photos: photosForSave,
        ...(isPhotoOnly ? { photoOnly: true } : {}),
        ...(job.fromPhotoUpload ? { fromPhotoUpload: true } : {}),
        ...(aiCurated ? { aiCurated: true } : {}),
        ...(shouldReplaceExistingHero && Boolean(targetMatchId)
          ? { replaceExistingHero: true }
          : {}),
      });

      this.rememberUploadedUrls(
        job,
        saved.uploadedUrlByDataUrl,
        isPhotoOnly ? undefined : keptDataUrls
      );
      if (shouldReplaceExistingHero && Boolean(targetMatchId)) {
        job.replaceExistingHero = false;
      }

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

      job.savedItemId = saved.itemId;
      job.matchedExistingItemId = saved.itemId;
      job.completedAtMs = this.now();

      const completedFind: CompletedFindSummary = {
        id: saved.itemId,
        title: saved.title,
        historyScore: saved.historyScore,
        merged: saved.merged,
      };

      this.onItemSaved?.({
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
        photoCount: candidatePhotos.length,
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
