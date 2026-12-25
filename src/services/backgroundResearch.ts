import type {
  Coordinates,
  HistorianResearchResult,
  HouseMembership,
  InFlightTreasureSummary,
  TreasureRecord,
  UserProfile,
} from '../types/treasure';
import { researchStoryWithGemini } from './aiCascade';
import { logClientError } from './clientLogger';
import { getActiveModelNames } from './firebase';
import { requestBrowserCoordinates, saveOrMergeHouseTreasure } from './houseService';
import { filterSharpPhotoSet } from './treasureMerge';

export interface CapturedHuntPhoto {
  dataUrl: string;
  sharpness: number;
  isDetail?: boolean;
}

export interface EnqueueTreasureResearchInput {
  user: UserProfile;
  house: HouseMembership;
  workingTitle: string;
  visualSummary: string;
  preliminarySummary: string;
  matchedExistingTreasureId: string | null;
  initialPhoto: CapturedHuntPhoto;
  cachedCoords?: Coordinates | null;
}

export interface BackgroundResearchQueueDeps {
  maxConcurrency?: number;
  recentDedupeGraceMs?: number;
  now?: () => number;
  getLatestTreasures: () => TreasureRecord[];
  researchFn?: (params: {
    photoDataUrls: string[];
    workingTitle: string;
    preliminarySummary: string;
  }) => Promise<HistorianResearchResult>;
  getCoordsFn?: () => Promise<Coordinates>;
  saveFn?: (params: {
    user: UserProfile;
    house: HouseMembership;
    coords: Coordinates;
    existingTreasures: TreasureRecord[];
    matchedExistingTreasureId: string | null;
    research: HistorianResearchResult;
    photos: CapturedHuntPhoto[];
  }) => Promise<{
    savedTreasure: TreasureRecord;
    updatedList: TreasureRecord[];
    merged: boolean;
  }>;
  onTreasureSaved?: (result: {
    jobId: string;
    savedTreasure: TreasureRecord;
    updatedList: TreasureRecord[];
    merged: boolean;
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
  cachedCoords: Coordinates | null;
  revision: number;
  queuedRevision: number;
  runningRevision: number;
  savedTreasureId: string | null;
  completedAtMs: number | null;
  failed: boolean;
}

/**
 * Runs deep historical research (Stage 3 Gemini + Google Search Grounding + Storage/Firestore save)
 * asynchronously in the background so the live camera hunt never blocks or freezes.
 *
 * If the user leans in for a close-up stamp/signature shot after tagging:
 * - While initial research is still running: supersedes revision 1 before saving and re-runs
 *   with both overview + detail photos so only one complete scored treasure is written.
 * - After initial research already saved: merges the new close-up photo and updated research
 *   into that exact savedTreasureId with zero duplicates.
 */
export class BackgroundResearchQueue {
  private readonly maxConcurrency: number;
  private readonly recentDedupeGraceMs: number;
  private readonly now: () => number;
  private readonly getLatestTreasures: () => TreasureRecord[];
  private readonly researchFn: NonNullable<BackgroundResearchQueueDeps['researchFn']>;
  private readonly getCoordsFn: NonNullable<BackgroundResearchQueueDeps['getCoordsFn']>;
  private readonly saveFn: NonNullable<BackgroundResearchQueueDeps['saveFn']>;
  private readonly onTreasureSaved?: BackgroundResearchQueueDeps['onTreasureSaved'];
  private readonly onJobError?: BackgroundResearchQueueDeps['onJobError'];

  private readonly jobs = new Map<string, ResearchJobState>();
  private readonly pendingQueue: Array<{ jobId: string; revision: number }> = [];
  private activeWorkers = 0;
  private nextSeq = 1;

  constructor(deps: BackgroundResearchQueueDeps) {
    this.maxConcurrency = Math.max(1, deps.maxConcurrency ?? 2);
    this.recentDedupeGraceMs = deps.recentDedupeGraceMs ?? 6_000;
    this.now = deps.now ?? (() => Date.now());
    this.getLatestTreasures = deps.getLatestTreasures;
    this.researchFn = deps.researchFn ?? researchStoryWithGemini;
    this.getCoordsFn = deps.getCoordsFn ?? requestBrowserCoordinates;
    this.saveFn = deps.saveFn ?? saveOrMergeHouseTreasure;
    this.onTreasureSaved = deps.onTreasureSaved;
    this.onJobError = deps.onJobError;
  }

  enqueue(input: EnqueueTreasureResearchInput): string {
    this.pruneExpiredCompleted();

    // If matchedExistingTreasureId points to an already in-flight job, attach photo if sharper/detail instead of duplicating.
    if (input.matchedExistingTreasureId && this.jobs.has(input.matchedExistingTreasureId)) {
      const existingJob = this.jobs.get(input.matchedExistingTreasureId)!;
      const sharpestSoFar = existingJob.photos.reduce(
        (max, p) => Math.max(max, p.sharpness),
        0
      );
      if (input.initialPhoto.isDetail || input.initialPhoto.sharpness > sharpestSoFar + 4) {
        this.attachCloseUpPhoto(existingJob.jobId, input.initialPhoto);
      }
      return existingJob.jobId;
    }

    const jobId = `pending_${this.now()}_${this.nextSeq++}`;
    const job: ResearchJobState = {
      jobId,
      user: input.user,
      house: input.house,
      workingTitle: input.workingTitle,
      visualSummary: input.visualSummary || input.workingTitle,
      preliminarySummary: input.preliminarySummary || input.visualSummary || input.workingTitle,
      matchedExistingTreasureId: input.matchedExistingTreasureId,
      photos: input.initialPhoto.dataUrl ? [input.initialPhoto] : [],
      cachedCoords: input.cachedCoords ?? null,
      revision: 1,
      queuedRevision: 1,
      runningRevision: 0,
      savedTreasureId: null,
      completedAtMs: null,
      failed: false,
    };

    this.jobs.set(jobId, job);
    this.scheduleRevision(jobId, 1);
    return jobId;
  }

  /**
   * Attaches a sharp close-up detail photo (e.g., clock dial signature or bottom potter's stamp)
   * to an in-flight or recently completed tag job without creating a second treasure entry.
   */
  attachCloseUpPhoto(jobId: string, photo: CapturedHuntPhoto): boolean {
    const job = this.jobs.get(jobId);
    if (!job || !photo.dataUrl) {
      return false;
    }

    job.photos = [
      ...job.photos,
      {
        dataUrl: photo.dataUrl,
        sharpness: photo.sharpness,
        isDetail: photo.isDetail ?? true,
      },
    ];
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
          id: job.jobId,
          title: job.workingTitle,
          visualSummary: job.visualSummary,
        });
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
        job.revision += 1;
        this.jobs.delete(jobId);
      }
    }
  }

  private pruneExpiredCompleted(): void {
    const t = this.now();
    for (const [id, job] of this.jobs.entries()) {
      if (job.completedAtMs !== null && t - job.completedAtMs > 60_000) {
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
  }

  private async executeRevision(job: ResearchJobState, myRevision: number): Promise<void> {
    job.runningRevision = myRevision;
    const crispPhotos = filterSharpPhotoSet(job.photos.filter((p) => Boolean(p.dataUrl))).kept;
    if (crispPhotos.length === 0) {
      job.completedAtMs = this.now();
      return;
    }

    try {
      const research = await this.researchFn({
        photoDataUrls: crispPhotos.map((p) => p.dataUrl),
        workingTitle: job.workingTitle,
        preliminarySummary: job.preliminarySummary,
      });

      // Superseded by a newer revision (e.g., user leaned in with a close-up stamp photo).
      if (job.revision !== myRevision) {
        return;
      }

      const coords = job.cachedCoords ?? (await this.getCoordsFn());
      if (job.revision !== myRevision) {
        return;
      }

      const targetMatchId = job.savedTreasureId ?? job.matchedExistingTreasureId;
      const saved = await this.saveFn({
        user: job.user,
        house: job.house,
        coords,
        existingTreasures: this.getLatestTreasures(),
        matchedExistingTreasureId: targetMatchId,
        research,
        photos: crispPhotos,
      });

      job.savedTreasureId = saved.savedTreasure.id;
      job.matchedExistingTreasureId = saved.savedTreasure.id;

      if (job.revision === myRevision) {
        job.completedAtMs = this.now();
      }

      this.onTreasureSaved?.({
        jobId: job.jobId,
        savedTreasure: saved.savedTreasure,
        updatedList: saved.updatedList,
        merged: saved.merged,
      });
    } catch (err) {
      if (job.revision !== myRevision) {
        return;
      }
      job.failed = true;
      job.completedAtMs = this.now();
      logClientError('backgroundResearchQueue', err, {
        houseId: job.house.houseId,
        workingTitle: job.workingTitle,
        model: getActiveModelNames().stage3Historian,
        photoCount: crispPhotos.length,
      });
      this.onJobError?.({
        jobId: job.jobId,
        workingTitle: job.workingTitle,
        error: err,
      });
    }
  }
}
