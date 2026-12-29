import { useEffect, useRef, useState } from 'react';
import type {
  HouseMembership,
  InFlightItemSummary,
  HistoryItem,
  UploadedPhotoBucket,
  UserProfile,
} from '../types/history';
import { bucketUploadedPhotosWithGemini } from '../services/aiCascade';
import type {
  BackgroundResearchQueue,
  CapturedScanPhoto,
} from '../services/backgroundResearch';
import { logClientError } from '../services/clientLogger';
import {
  prepareUploadedPhoto,
  type PreparedUploadedPhoto,
} from '../services/photoUploadProcessor';
import {
  formatActionableError,
  toActionableError,
  type ActionableError,
} from '../services/plainErrors';
import { MAX_UPLOAD_PHOTOS } from '../services/historyMerge';

interface UploadPhotosDialogDeps {
  preparePhotoFn?: (file: File, index: number) => Promise<PreparedUploadedPhoto>;
  bucketPhotosFn?: (params: {
    previewDataUrls: string[];
    existingItems: HistoryItem[];
    inFlightItems?: InFlightItemSummary[];
  }) => Promise<UploadedPhotoBucket[]>;
}

interface UploadPhotosDialogProps {
  open: boolean;
  files: File[];
  batchKey: number;
  user: UserProfile;
  house: HouseMembership;
  existingItems: HistoryItem[];
  researchQueue: BackgroundResearchQueue;
  onPickDifferentPhotos: () => void;
  onViewLeaderboard: () => void;
  onClose: () => void;
  returnLabel?: string;
  deps?: UploadPhotosDialogDeps;
}

type UploadPhase =
  | 'idle'
  | 'over-limit'
  | 'preparing'
  | 'grouping'
  | 'researching'
  | 'done'
  | 'error';

interface BucketProgressRow {
  id: string;
  title: string;
  photoCount: number;
  coverPreviewUrl: string;
  status: 'working' | 'saved' | 'merged' | 'error';
  errorText?: ActionableError;
}

export function UploadPhotosDialog({
  open,
  files,
  batchKey,
  user,
  house,
  existingItems,
  researchQueue,
  onPickDifferentPhotos,
  onViewLeaderboard,
  onClose,
  returnLabel = 'Back to List',
  deps,
}: UploadPhotosDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const runIdRef = useRef(0);

  const latestPropsRef = useRef({
    user,
    house,
    existingItems,
    researchQueue,
    deps,
  });
  latestPropsRef.current = { user, house, existingItems, researchQueue, deps };

  const [phase, setPhase] = useState<UploadPhase>('idle');
  const [preparedCount, setPreparedCount] = useState(0);
  const [bucketRows, setBucketRows] = useState<BucketProgressRow[]>([]);
  const [errorMessage, setErrorMessage] = useState<ActionableError | null>(null);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const keepScreenAwake =
    open && (phase === 'preparing' || phase === 'grouping' || phase === 'researching');

  useEffect(() => {
    if (!keepScreenAwake || typeof navigator === 'undefined' || !('wakeLock' in navigator)) {
      return;
    }

    let active = true;
    let sentinel: WakeLockSentinel | null = null;

    const acquire = async () => {
      if (
        !active ||
        sentinel ||
        (typeof document !== 'undefined' && document.visibilityState !== 'visible')
      ) {
        return;
      }
      try {
        const lock = await navigator.wakeLock.request('screen');
        if (!active) {
          await lock.release().catch(() => {});
          return;
        }
        sentinel = lock;
        lock.addEventListener('release', () => {
          if (sentinel === lock) {
            sentinel = null;
          }
        });
      } catch {
        // Ignore when browser denies wake lock (e.g. battery saver or background tab).
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void acquire();
      }
    };

    void acquire();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      active = false;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      const current = sentinel;
      sentinel = null;
      if (current) {
        void current.release().catch(() => {});
      }
    };
  }, [keepScreenAwake]);

  async function startBucketingAndResearch(batchFiles: File[], myRunId: number) {
    setPhase('preparing');
    setPreparedCount(0);
    setBucketRows([]);
    setErrorMessage(null);

    const {
      user: activeUser,
      house: activeHouse,
      existingItems: knownItems,
      researchQueue: queue,
      deps: customDeps,
    } = latestPropsRef.current;

    const prepareFn = customDeps?.preparePhotoFn ?? prepareUploadedPhoto;
    const bucketFn = customDeps?.bucketPhotosFn ?? bucketUploadedPhotosWithGemini;

    try {
      const prepared: PreparedUploadedPhoto[] = [];
      for (let i = 0; i < batchFiles.length; i++) {
        const item = await prepareFn(batchFiles[i], i);
        if (runIdRef.current !== myRunId) return;
        prepared.push(item);
        setPreparedCount(i + 1);
      }

      setPhase('grouping');
      const buckets = await bucketFn({
        previewDataUrls: prepared.map((p) => p.previewDataUrl),
        existingItems: knownItems,
        inFlightItems: queue.getInFlightCatalog(),
      });
      if (runIdRef.current !== myRunId) return;

      if (buckets.length === 0) {
        throw new Error('Could not find any photos to research.');
      }

      const initialRows: BucketProgressRow[] = buckets.map((bucket, bIdx) => {
        const coverPhoto = prepared[bucket.heroPhotoIndex] ?? prepared[bucket.photoIndices[0]];
        return {
          id: `bucket_${myRunId}_${bIdx}`,
          title: bucket.workingTitle,
          photoCount: bucket.photoIndices.length,
          coverPreviewUrl: coverPhoto?.previewDataUrl ?? '',
          status: 'working',
        };
      });

      setBucketRows(initialRows);
      setPhase('researching');

      let remaining = buckets.length;
      buckets.forEach((bucket, bIdx) => {
        const detailSet = new Set(bucket.detailPhotoIndices);
        const clusterPhotos: CapturedScanPhoto[] = bucket.photoIndices.map((pIdx) => {
          const src = prepared[pIdx];
          const isHero = pIdx === bucket.heroPhotoIndex;
          return {
            dataUrl: src.fullDataUrl,
            sharpness: src.sharpness,
            isDetail: isHero ? false : detailSet.has(pIdx),
            ...(isHero ? { preferredHero: true } : {}),
          };
        });

        const rowId = initialRows[bIdx].id;
        queue.enqueue({
          user: activeUser,
          house: activeHouse,
          workingTitle: bucket.workingTitle,
          visualSummary: bucket.visualSummary,
          preliminarySummary: bucket.visualSummary,
          matchedExistingItemId: bucket.matchedExistingItemId,
          initialPhotos: clusterPhotos,
          fromPhotoUpload: true,
          onJobSettled: (outcome) => {
            if (runIdRef.current !== myRunId) return;
            setBucketRows((prev) =>
              prev.map((row) => {
                if (row.id !== rowId) return row;
                if (outcome.status === 'saved') {
                  return {
                    ...row,
                    title: outcome.completedFind.title || row.title,
                    status: outcome.completedFind.merged ? 'merged' : 'saved',
                  };
                }
                return {
                  ...row,
                  status: 'error',
                  errorText: toActionableError(outcome.error, {
                    whatHappened: 'Could not finish researching this item.',
                    howToFix: 'Please try uploading this photo again.',
                  }),
                };
              })
            );
            remaining = Math.max(0, remaining - 1);
            if (remaining === 0 && runIdRef.current === myRunId) {
              setPhase('done');
            }
          },
        });
      });
    } catch (err) {
      if (runIdRef.current !== myRunId) return;
      logClientError('uploadPhotosPipeline', err, {
        houseId: activeHouse.houseId,
        fileCount: batchFiles.length,
      });
      setErrorMessage(
        toActionableError(err, {
          whatHappened: 'Could not process those photos right now.',
          howToFix: 'Please pick standard phone photos and try again.',
        })
      );
      setPhase('error');
    }
  }

  useEffect(() => {
    if (!open || files.length === 0) {
      return;
    }

    runIdRef.current += 1;
    const myRunId = runIdRef.current;
    setErrorMessage(null);
    setBucketRows([]);

    if (files.length > MAX_UPLOAD_PHOTOS) {
      setPhase('over-limit');
      return;
    }

    void startBucketingAndResearch(files, myRunId);
    // Intentionally re-run only when a new batch is opened (files are read from this trigger).
  }, [batchKey, open]);

  function handleDismiss() {
    runIdRef.current += 1;
    onClose();
  }

  const settledCount = bucketRows.filter((r) => r.status !== 'working').length;
  const savedCount = bucketRows.filter(
    (r) => r.status === 'saved' || r.status === 'merged'
  ).length;
  const firstRowError = bucketRows.find((r) => r.errorText)?.errorText ?? null;

  const progressPct =
    phase === 'preparing'
      ? Math.max(8, Math.round((preparedCount / Math.max(1, files.length)) * 30))
      : phase === 'grouping'
        ? 45
        : phase === 'researching'
          ? 50 + Math.round((settledCount / Math.max(1, bucketRows.length)) * 45)
          : phase === 'done'
            ? 100
            : 15;

  let headingText = `Add Photos to ${house.nickname}`;
  if (phase === 'over-limit') {
    headingText = 'Too Many Photos Selected';
  } else if (phase === 'preparing') {
    headingText = `Preparing Photos (${preparedCount} of ${files.length})...`;
  } else if (phase === 'grouping') {
    headingText = `Grouping ${files.length} Photo${files.length === 1 ? '' : 's'} by Item...`;
  } else if (phase === 'researching') {
    headingText = `Researching ${bucketRows.length} Item${bucketRows.length === 1 ? '' : 's'} (${settledCount} of ${bucketRows.length})...`;
  } else if (phase === 'done') {
    headingText = `Saved ${savedCount} Item${savedCount === 1 ? '' : 's'} to ${house.nickname}`;
  } else if (phase === 'error') {
    headingText = 'Could Not Add Photos';
  }

  return (
    <dialog
      ref={dialogRef}
      id="upload-photos-dialog"
      className="family-dialog upload-dialog"
      aria-labelledby="upload-dialog-title"
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        runIdRef.current += 1;
        onClose();
      }}
    >
      <h1 id="upload-dialog-title" className="upload-dialog-heading">
        {headingText}
      </h1>

      {phase === 'over-limit' && (
        <div className="stack-sm">
          <div role="alert" className="status-banner status-warn upload-banner-compact">
            You chose {files.length} photos. Please choose {MAX_UPLOAD_PHOTOS} photos or fewer at
            one time.
          </div>
          <nav aria-label="Photo limit choices" className="bottom-bar-actions">
            <button
              type="button"
              id="btn-upload-repick-limit"
              className="btn btn-primary bottom-bar-btn"
              onClick={onPickDifferentPhotos}
            >
              Choose Up to {MAX_UPLOAD_PHOTOS}
            </button>
            <button
              type="button"
              id="btn-upload-cancel-limit"
              className="btn btn-secondary bottom-bar-btn"
              onClick={handleDismiss}
            >
              {returnLabel}
            </button>
          </nav>
        </div>
      )}

      {(phase === 'preparing' ||
        phase === 'grouping' ||
        phase === 'researching' ||
        phase === 'done') && (
        <div className="stack-sm">
          <progress
            className="upload-progress"
            value={progressPct}
            max={100}
            aria-label="Photo upload and research progress"
          />

          {(phase === 'preparing' || phase === 'grouping' || phase === 'researching') && (
            <p className="status-banner status-info upload-banner-compact">
              Please keep your phone open on this page until saving finishes.
            </p>
          )}

          {(phase === 'preparing' || phase === 'grouping') && (
            <p className="field-hint">
              {phase === 'preparing'
                ? 'Reading your selected photos...'
                : 'Matching angles and stamps of the same item together...'}
            </p>
          )}

          {bucketRows.length > 0 && (
            <ul className="upload-bucket-list" role="list">
              {bucketRows.map((row) => (
                <li key={row.id} className="upload-bucket-row">
                  {row.coverPreviewUrl && (
                    <img
                      src={row.coverPreviewUrl}
                      alt={row.title}
                      className="upload-bucket-thumb"
                    />
                  )}
                  <div className="upload-bucket-copy">
                    <span className="upload-bucket-title">{row.title}</span>
                    <span className="upload-bucket-note">
                      {row.photoCount > 1
                        ? `${row.photoCount} photos grouped · Cover chosen`
                        : '1 photo'}
                    </span>
                  </div>
                  <span
                    className={`upload-status-pill ${
                      row.status === 'saved' || row.status === 'merged'
                        ? 'upload-status-saved'
                        : row.status === 'error'
                          ? 'upload-status-error'
                          : 'upload-status-working'
                    }`}
                  >
                    {row.status === 'saved'
                      ? 'Saved'
                      : row.status === 'merged'
                        ? 'Updated'
                        : row.status === 'error'
                          ? 'Not Saved'
                          : 'Working'}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {firstRowError && (
            <div role="alert" className="status-banner status-error upload-banner-compact">
              {formatActionableError(firstRowError)}
            </div>
          )}

          <nav aria-label="Upload progress choices" className="bottom-bar-actions">
            {(phase === 'researching' || phase === 'done') && returnLabel !== 'Back to List' && (
              <button
                type="button"
                id="btn-upload-view-list"
                className="btn btn-primary bottom-bar-btn"
                onClick={() => {
                  handleDismiss();
                  onViewLeaderboard();
                }}
              >
                History List
              </button>
            )}
            <button
              type="button"
              id="btn-upload-close-progress"
              className={`btn ${
                (phase === 'researching' || phase === 'done') && returnLabel === 'Back to List'
                  ? 'btn-primary'
                  : 'btn-secondary'
              } bottom-bar-btn`}
              onClick={handleDismiss}
            >
              {returnLabel}
            </button>
          </nav>
        </div>
      )}

      {phase === 'error' && (
        <div className="stack-sm">
          <div role="alert" className="status-banner status-error upload-banner-compact">
            {errorMessage
              ? formatActionableError(errorMessage)
              : 'Could not process those photos right now. Please pick standard phone photos and try again.'}
          </div>
          <nav aria-label="Error choices" className="bottom-bar-actions">
            <button
              type="button"
              id="btn-upload-retry-pick"
              className="btn btn-primary bottom-bar-btn"
              onClick={onPickDifferentPhotos}
            >
              Pick Again
            </button>
            <button
              type="button"
              id="btn-upload-close-error"
              className="btn btn-secondary bottom-bar-btn"
              onClick={handleDismiss}
            >
              {returnLabel}
            </button>
          </nav>
        </div>
      )}
    </dialog>
  );
}
