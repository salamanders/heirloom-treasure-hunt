import { useEffect, useRef, useState } from 'react';
import type {
  HouseMembership,
  InFlightTreasureSummary,
  PhotoLocationCheckInput,
  TreasureRecord,
  UploadedPhotoBucket,
  UserProfile,
  VerifyPhotoLocationsResponse,
} from '../types/treasure';
import { bucketUploadedPhotosWithGemini } from '../services/aiCascade';
import type {
  BackgroundResearchQueue,
  CapturedHuntPhoto,
} from '../services/backgroundResearch';
import { logClientError } from '../services/clientLogger';
import { checkHousePhotoLocations } from '../services/houseService';
import {
  extractUploadedPhotosGps,
  formatPhotoDistancePlain,
  prepareUploadedPhoto,
  type PreparedUploadedPhoto,
} from '../services/photoUploadProcessor';
import { toPlainEnglishError } from '../services/plainErrors';
import { MAX_UPLOAD_PHOTOS } from '../services/treasureMerge';

interface UploadPhotosDialogDeps {
  extractGpsFn?: (files: File[]) => Promise<PhotoLocationCheckInput[]>;
  checkLocationsFn?: (
    houseId: string,
    photos: PhotoLocationCheckInput[]
  ) => Promise<VerifyPhotoLocationsResponse>;
  preparePhotoFn?: (file: File, index: number) => Promise<PreparedUploadedPhoto>;
  bucketPhotosFn?: (params: {
    previewDataUrls: string[];
    existingTreasures: TreasureRecord[];
    inFlightTreasures?: InFlightTreasureSummary[];
  }) => Promise<UploadedPhotoBucket[]>;
}

interface UploadPhotosDialogProps {
  open: boolean;
  files: File[];
  batchKey: number;
  user: UserProfile;
  house: HouseMembership;
  existingTreasures: TreasureRecord[];
  researchQueue: BackgroundResearchQueue;
  onPickDifferentPhotos: () => void;
  onViewLeaderboard: () => void;
  onClose: () => void;
  deps?: UploadPhotosDialogDeps;
}

type UploadPhase =
  | 'idle'
  | 'over-limit'
  | 'checking-location'
  | 'location-warning'
  | 'preparing'
  | 'grouping'
  | 'researching'
  | 'done'
  | 'error';

interface FlaggedRawPhoto {
  batchNum: number;
  fileName: string;
  previewUrl: string;
  reasonText: string;
}

interface BucketProgressRow {
  id: string;
  title: string;
  photoCount: number;
  coverPreviewUrl: string;
  status: 'working' | 'saved' | 'merged' | 'error';
  errorText?: string;
}

export function UploadPhotosDialog({
  open,
  files,
  batchKey,
  user,
  house,
  existingTreasures,
  researchQueue,
  onPickDifferentPhotos,
  onViewLeaderboard,
  onClose,
  deps,
}: UploadPhotosDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const runIdRef = useRef(0);
  const objectUrlsRef = useRef<string[]>([]);

  const latestPropsRef = useRef({
    user,
    house,
    existingTreasures,
    researchQueue,
    deps,
  });
  latestPropsRef.current = { user, house, existingTreasures, researchQueue, deps };

  const [phase, setPhase] = useState<UploadPhase>('idle');
  const [maxRadiusMeters, setMaxRadiusMeters] = useState(150);
  const [outsideCount, setOutsideCount] = useState(0);
  const [missingCount, setMissingCount] = useState(0);
  const [flaggedPhotos, setFlaggedPhotos] = useState<FlaggedRawPhoto[]>([]);
  const [preparedCount, setPreparedCount] = useState(0);
  const [bucketRows, setBucketRows] = useState<BucketProgressRow[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  function revokeFlaggedObjectUrls() {
    for (const url of objectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    objectUrlsRef.current = [];
  }

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      revokeFlaggedObjectUrls();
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

  async function startBucketingAndResearch(batchFiles: File[], myRunId: number) {
    revokeFlaggedObjectUrls();
    setPhase('preparing');
    setPreparedCount(0);
    setBucketRows([]);
    setErrorMessage(null);

    const {
      user: activeUser,
      house: activeHouse,
      existingTreasures: knownTreasures,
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
        existingTreasures: knownTreasures,
        inFlightTreasures: queue.getInFlightCatalog(),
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
        const clusterPhotos: CapturedHuntPhoto[] = bucket.photoIndices.map((pIdx) => {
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
          matchedExistingTreasureId: bucket.matchedExistingTreasureId,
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
                  errorText: toPlainEnglishError(
                    outcome.error,
                    'Could not finish researching this item.'
                  ),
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
        toPlainEnglishError(err, 'Could not process those photos right now. Please try again.')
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
    revokeFlaggedObjectUrls();
    setErrorMessage(null);
    setBucketRows([]);
    setFlaggedPhotos([]);
    setOutsideCount(0);
    setMissingCount(0);

    if (files.length > MAX_UPLOAD_PHOTOS) {
      setPhase('over-limit');
      return;
    }

    setPhase('checking-location');

    const { house: activeHouse, deps: customDeps } = latestPropsRef.current;
    const extractGps = customDeps?.extractGpsFn ?? extractUploadedPhotosGps;
    const checkLocations = customDeps?.checkLocationsFn ?? checkHousePhotoLocations;

    (async () => {
      try {
        const gpsInputs = await extractGps(files);
        if (runIdRef.current !== myRunId) return;

        const checkRes = await checkLocations(activeHouse.houseId, gpsInputs);
        if (runIdRef.current !== myRunId) return;

        if (checkRes.allMatched) {
          await startBucketingAndResearch(files, myRunId);
          return;
        }

        let outside = 0;
        let missing = 0;
        const flagged: FlaggedRawPhoto[] = [];

        checkRes.results.forEach((res, idx) => {
          if (res.matchesHouse) return;
          const file = files[idx];
          if (!file) return;
          if (res.status === 'outside_house') {
            outside += 1;
          } else {
            missing += 1;
          }
          const previewUrl = URL.createObjectURL(file);
          objectUrlsRef.current.push(previewUrl);
          flagged.push({
            batchNum: idx + 1,
            fileName: file.name || '',
            previewUrl,
            reasonText:
              res.status === 'outside_house'
                ? formatPhotoDistancePlain(res.distanceMeters)
                : 'No saved location',
          });
        });

        setMaxRadiusMeters(Math.round(checkRes.maxRadiusMeters || 150));
        setOutsideCount(outside);
        setMissingCount(missing);
        setFlaggedPhotos(flagged);
        setPhase('location-warning');
      } catch (err) {
        if (runIdRef.current !== myRunId) return;
        logClientError('checkHousePhotoLocations', err, {
          houseId: activeHouse.houseId,
          fileCount: files.length,
        });
        setErrorMessage(
          toPlainEnglishError(
            err,
            'Could not verify the photo locations right now. Please check your connection and try again.'
          )
        );
        setPhase('error');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchKey, open]);

  function handleDismiss() {
    runIdRef.current += 1;
    revokeFlaggedObjectUrls();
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

  let headingText = `Upload Photos to ${house.nickname}`;
  if (phase === 'over-limit') {
    headingText = 'Too Many Photos Selected';
  } else if (phase === 'checking-location') {
    headingText = `Checking ${files.length} Photo${files.length === 1 ? '' : 's'}...`;
  } else if (phase === 'location-warning') {
    headingText = 'Check Photo Location';
  } else if (phase === 'preparing') {
    headingText = `Preparing Photos (${preparedCount} of ${files.length})...`;
  } else if (phase === 'grouping') {
    headingText = `Grouping ${files.length} Photo${files.length === 1 ? '' : 's'} by Item...`;
  } else if (phase === 'researching') {
    headingText = `Researching ${bucketRows.length} Item${bucketRows.length === 1 ? '' : 's'} (${settledCount} of ${bucketRows.length})...`;
  } else if (phase === 'done') {
    headingText = `Saved ${savedCount} Item${savedCount === 1 ? '' : 's'} to ${house.nickname}`;
  } else if (phase === 'error') {
    headingText = 'Could Not Upload Photos';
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
        revokeFlaggedObjectUrls();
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
              autoFocus
            >
              Choose Up to {MAX_UPLOAD_PHOTOS}
            </button>
            <button
              type="button"
              id="btn-upload-cancel-limit"
              className="btn btn-secondary bottom-bar-btn"
              onClick={handleDismiss}
            >
              Cancel
            </button>
          </nav>
        </div>
      )}

      {phase === 'checking-location' && (
        <div className="stack-sm">
          <progress className="upload-progress" aria-label="Checking photo locations" />
          <p className="field-hint">
            Checking whether photo locations match {house.nickname}...
          </p>
          <nav aria-label="Cancel check" className="bottom-bar-actions">
            <button
              type="button"
              id="btn-upload-cancel-check"
              className="btn btn-secondary bottom-bar-btn"
              onClick={handleDismiss}
            >
              Cancel
            </button>
          </nav>
        </div>
      )}

      {phase === 'location-warning' && (
        <div className="stack-sm">
          <div role="alert" className="status-banner status-warn upload-banner-compact">
            {outsideCount > 0 && (
              <p style={{ margin: 0 }}>
                {outsideCount} of {files.length} photo{files.length === 1 ? '' : 's'} taken more
                than {maxRadiusMeters} meters from {house.nickname}.
              </p>
            )}
            {missingCount > 0 && (
              <p style={{ margin: outsideCount > 0 ? '0.25rem 0 0' : 0 }}>
                {missingCount} of {files.length} photo{files.length === 1 ? '' : 's'} missing a
                saved location.
              </p>
            )}
          </div>

          {flaggedPhotos.length > 0 && (
            <div className="upload-flagged-strip" aria-label="Photos with location warnings">
              {flaggedPhotos.map((item) => (
                <div key={item.batchNum} className="upload-flagged-card">
                  <img
                    src={item.previewUrl}
                    alt={`Photo ${item.batchNum}`}
                    className="upload-flagged-thumb"
                  />
                  <div className="upload-flagged-copy">
                    <span className="upload-flagged-name">
                      Photo {item.batchNum}
                      {item.fileName ? ` (${item.fileName})` : ''}
                    </span>
                    <span className="upload-flagged-reason">{item.reasonText}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

          <nav aria-label="Location warning choices" className="bottom-bar-actions">
            <button
              type="button"
              id="btn-upload-anyway"
              className="btn btn-primary bottom-bar-btn"
              onClick={() => void startBucketingAndResearch(files, runIdRef.current)}
            >
              Upload Anyway
            </button>
            <button
              type="button"
              id="btn-upload-pick-again"
              className="btn btn-secondary bottom-bar-btn"
              onClick={onPickDifferentPhotos}
              autoFocus
            >
              Pick Again
            </button>
            <button
              type="button"
              id="btn-upload-cancel-warn"
              className="btn btn-secondary bottom-bar-btn"
              onClick={handleDismiss}
            >
              Cancel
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
                          ? 'Error'
                          : 'Working'}
                  </span>
                </li>
              ))}
            </ul>
          )}

          {firstRowError && (
            <div role="alert" className="status-banner status-error upload-banner-compact">
              {firstRowError}
            </div>
          )}

          <nav aria-label="Upload progress choices" className="bottom-bar-actions">
            {(phase === 'researching' || phase === 'done') && (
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
              className="btn btn-secondary bottom-bar-btn"
              onClick={handleDismiss}
            >
              {phase === 'preparing' || phase === 'grouping' ? 'Cancel' : 'Close'}
            </button>
          </nav>
        </div>
      )}

      {phase === 'error' && (
        <div className="stack-sm">
          <div role="alert" className="status-banner status-error upload-banner-compact">
            {errorMessage || 'Could not process those photos right now.'}
          </div>
          <nav aria-label="Error choices" className="bottom-bar-actions">
            <button
              type="button"
              id="btn-upload-retry-pick"
              className="btn btn-primary bottom-bar-btn"
              onClick={onPickDifferentPhotos}
              autoFocus
            >
              Pick Again
            </button>
            <button
              type="button"
              id="btn-upload-close-error"
              className="btn btn-secondary bottom-bar-btn"
              onClick={handleDismiss}
            >
              Close
            </button>
          </nav>
        </div>
      )}
    </dialog>
  );
}
