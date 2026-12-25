import { useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import type {
  CompletedFindSummary,
  HouseMembership,
  HuntStage,
  ScoutCandidate,
  TreasureRecord,
  UserProfile,
} from '../types/treasure';
import {
  RestingPhoneDetector,
  RollingSharpFrameBuffer,
  classifyCandidateSelection,
  computeFrameDelta,
  computeScenePerceptualHash,
  cropNormalizedBoxWithSharpness,
  extractSmallGrayscale,
  getBoxAreaRatio,
  materializeFrameDataUrl,
  sceneHashDistance,
} from '../vision/frameAnalyzer';
import { didTimerJumpAcrossSleep } from '../vision/cameraLifecycle';
import {
  MIN_VISUAL_DETAIL_SCORE,
  MultiPatchTracker,
  OnDeviceSceneEmbedder,
  RollingGrayBreadcrumbBuffer,
  type TrackStartItem,
  computeVisualDetailScore,
} from '../vision/onDeviceVision';
import { paintOverlayToCanvas, type OverlayBox } from '../vision/overlayRenderer';
import { scoutRoomWithGemini } from '../services/aiCascade';
import type { BackgroundResearchQueue } from '../services/backgroundResearch';
import { getActiveModelNames } from '../services/firebase';
import { logClientError, logClientWarn } from '../services/clientLogger';
import { toPlainEnglishError } from '../services/plainErrors';
import { MIN_ADDITIONAL_PHOTO_SHARPNESS } from '../services/treasureMerge';
import { TRACKER_GRID_SIZE, useFrameCapture } from './useFrameCapture';
import type { EnsureCameraHealthyFn } from './useCameraStream';

const MIN_GUIDANCE_DWELL_MS = 8_000;
const MIN_GUIDE_BOX_LOCK_MS = 750;
const MIN_LEAN_IN_AFTER_TAG_MS = 1_100;
const SCOUT_COOLDOWN_MS = 1_500;
const EMPTY_SCOUT_RETRY_MS = 6_000;
const SAMPLE_INTERVAL_MS = 360;
const TRACKER_WHIP_PAN_DELTA = 32;
const MIN_SCOUT_SHARPNESS = 20;
const MIN_CLOSEUP_SHARPNESS = MIN_ADDITIONAL_PHOTO_SHARPNESS;
export const INITIAL_GUIDE_HEADING = 'Looking Around the Room';
export const INITIAL_GUIDE_TEXT =
  'Point your camera steadily at a wall, shelf, or piece of furniture to tag interesting old items while you explore.';

interface ActiveTagSession {
  jobId: string | null;
  matchedSavedId: string | null;
  candidate: ScoutCandidate;
  taggedAtMs: number;
  baselineHash: string;
  baselineEmbedding: Float32Array | null;
  closeUpAdded: boolean;
}

interface UseTreasureScannerOptions {
  user: UserProfile;
  house: HouseMembership;
  treasures: TreasureRecord[];
  researchQueue: BackgroundResearchQueue;
  latestCompletedFind: CompletedFindSummary | null;
  isActive: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  ensureCameraHealthyRef: MutableRefObject<EnsureCameraHealthyFn | null>;
  onClearBackgroundError: () => void;
}

/**
 * Owns the Stage 0 sampling loop (360ms), 140ms box tracker, live scout+coach call,
 * resting-phone sleep, lean-in close-up attachment, and non-blocking tag state machine.
 * Reads `treasures` and `stage` via refs so the 360ms interval never tears down on updates.
 */
export function useTreasureScanner({
  user,
  house,
  treasures,
  researchQueue,
  latestCompletedFind,
  isActive,
  videoRef,
  canvasRef,
  ensureCameraHealthyRef,
  onClearBackgroundError,
}: UseTreasureScannerOptions) {
  const frameCapture = useFrameCapture(videoRef);
  const frameCaptureRef = useRef(frameCapture);
  frameCaptureRef.current = frameCapture;

  const userRef = useRef(user);
  userRef.current = user;
  const houseRef = useRef(house);
  houseRef.current = house;
  const treasuresRef = useRef(treasures);
  treasuresRef.current = treasures;
  const queueRef = useRef(researchQueue);
  queueRef.current = researchQueue;
  const onClearBgErrorRef = useRef(onClearBackgroundError);
  onClearBgErrorRef.current = onClearBackgroundError;

  const embedderRef = useRef<OnDeviceSceneEmbedder | null>(null);
  const multiTrackerRef = useRef(new MultiPatchTracker(TRACKER_GRID_SIZE));
  const breadcrumbsRef = useRef(new RollingGrayBreadcrumbBuffer(28));
  const burstBufferRef = useRef(new RollingSharpFrameBuffer(6));
  const restDetectorRef = useRef(new RestingPhoneDetector(90_000, 2.6));

  const lastGrayRef = useRef<Uint8Array | null>(null);
  const lastTrackerGrayRef = useRef<Uint8Array | null>(null);
  const lastScoutHashRef = useRef<string>('');
  const lastScoutEmbeddingRef = useRef<Float32Array | null>(null);
  const lastScoutAtRef = useRef<number>(0);
  const scoutInFlightRef = useRef<boolean>(false);
  const scoutStartedAtRef = useRef<number>(0);
  const consecutiveEmptyScoutsRef = useRef<number>(0);

  const guidanceLockedUntilRef = useRef<number>(0);
  const guideCloserStartedAtRef = useRef<number>(0);
  const pendingGuideResetRef = useRef<boolean>(false);
  const liveOverlayBoxesRef = useRef<OverlayBox[]>([]);
  const trackedCandidateRef = useRef<ScoutCandidate | null>(null);
  const trackedCandidatesByIdRef = useRef<Map<string, ScoutCandidate>>(new Map());
  const activeTagRef = useRef<ActiveTagSession | null>(null);
  const lastAnnouncedFindIdRef = useRef<string | null>(null);

  const lastAccelMagRef = useRef<number | null>(null);
  const latestAccelDeltaRef = useRef<number>(0);
  const flowTokenRef = useRef<number>(0);
  const lastSampleTickAtRef = useRef<number>(0);
  const consecutiveNullFramesRef = useRef<number>(0);
  const watchdogRef = useRef({
    startedAt: Date.now(),
    ticks: 0,
    minDelta: Number.POSITIVE_INFINITY,
    maxDelta: 0,
    lastDelta: -1,
  });

  const [stage, setStage] = useState<HuntStage>('scouting');
  const stageRef = useRef<HuntStage>('scouting');
  stageRef.current = stage;
  const [guidanceHeading, setGuidanceHeading] = useState(INITIAL_GUIDE_HEADING);
  const [guidanceText, setGuidanceText] = useState(INITIAL_GUIDE_TEXT);
  const [scoutCandidates, setScoutCandidates] = useState<ScoutCandidate[]>([]);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const resetWatchdog = useCallback(() => {
    watchdogRef.current = {
      startedAt: Date.now(),
      ticks: 0,
      minDelta: Number.POSITIVE_INFINITY,
      maxDelta: 0,
      lastDelta: -1,
    };
  }, []);

  const paintOverlay = useCallback(
    (boxes: OverlayBox[], showArrow: boolean) => {
      paintOverlayToCanvas(canvasRef.current, boxes, showArrow);
    },
    [canvasRef]
  );

  const clearScoutSceneMemory = useCallback(() => {
    lastScoutHashRef.current = '';
    lastScoutEmbeddingRef.current = null;
    lastScoutAtRef.current = 0;
  }, []);

  const clearOverlayAndTracker = useCallback(() => {
    if (activeTagRef.current?.jobId) {
      queueRef.current.flushPendingJob(activeTagRef.current.jobId);
    }
    multiTrackerRef.current.clear();
    lastTrackerGrayRef.current = null;
    liveOverlayBoxesRef.current = [];
    trackedCandidateRef.current = null;
    trackedCandidatesByIdRef.current.clear();
    activeTagRef.current = null;
    paintOverlay([], false);
  }, [paintOverlay]);

  const handlePageHiddenReset = useCallback(() => {
    burstBufferRef.current.clear();
    breadcrumbsRef.current.clear();
    lastGrayRef.current = null;
    lastTrackerGrayRef.current = null;
    if (
      stageRef.current === 'scouting' ||
      stageRef.current === 'guide-closer' ||
      stageRef.current === 'tagged-live'
    ) {
      clearOverlayAndTracker();
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
      scoutStartedAtRef.current = 0;
    }
  }, [clearOverlayAndTracker]);

  const wakeAndResetScanStateAfterSleep = useCallback(() => {
    const now = Date.now();
    lastSampleTickAtRef.current = now;
    consecutiveNullFramesRef.current = 0;
    restDetectorRef.current.reset(now);
    resetWatchdog();
    lastGrayRef.current = null;
    lastTrackerGrayRef.current = null;
    breadcrumbsRef.current.clear();
    burstBufferRef.current.clear();

    const currentStage = stageRef.current;
    if (
      currentStage === 'idle-resting' ||
      currentStage === 'guide-closer' ||
      currentStage === 'tagged-live'
    ) {
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
      scoutStartedAtRef.current = 0;
      guidanceLockedUntilRef.current = 0;
      pendingGuideResetRef.current = false;
      clearScoutSceneMemory();
      clearOverlayAndTracker();
      setStage('scouting');
      setGuidanceHeading(INITIAL_GUIDE_HEADING);
      setGuidanceText(INITIAL_GUIDE_TEXT);
    } else if (currentStage === 'scouting' && scoutInFlightRef.current) {
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
      scoutStartedAtRef.current = 0;
      clearScoutSceneMemory();
    }
  }, [clearOverlayAndTracker, clearScoutSceneMemory, resetWatchdog]);

  const recoverToScoutingOnError = useCallback(
    (heading: string, err: unknown, fallbackMsg: string, resetStage: boolean = true) => {
      const msg = toPlainEnglishError(err, fallbackMsg);
      setErrorBanner(msg);
      setGuidanceHeading(heading);
      setGuidanceText(msg);
      guidanceLockedUntilRef.current = Date.now() + MIN_GUIDANCE_DWELL_MS;
      lastScoutHashRef.current = '';
      lastScoutEmbeddingRef.current = null;
      if (resetStage) {
        resetWatchdog();
        setStage('scouting');
      }
    },
    [resetWatchdog]
  );

  // Proximity callback bridges
  const handleProximityBlocked = useCallback(
    (distanceMeters: number, maxRadiusMeters: number = 150) => {
      setErrorBanner(null);
      clearOverlayAndTracker();
      setStage('outside-house-blocked');
      setGuidanceHeading('Outside the Family House Area');
      setGuidanceText(
        `You are about ${distanceMeters} meters from ${houseRef.current.nickname}. Scanning new items only works within ${maxRadiusMeters} meters of the house, so nobody can peek at a neighbor's things.`
      );
    },
    [clearOverlayAndTracker]
  );

  const handleProximityAllowed = useCallback(() => {
    setErrorBanner(null);
    setStage((prev) => {
      if (prev === 'outside-house-blocked') {
        setGuidanceHeading('Back Inside the Family House');
        setGuidanceText('Location confirmed. Ready to look around for treasures.');
        resetWatchdog();
        return 'scouting';
      }
      return prev;
    });
  }, [resetWatchdog]);

  const handleProximityError = useCallback((heading: string, text: string, banner: string) => {
    setGuidanceHeading(heading);
    setGuidanceText(text);
    setErrorBanner(banner);
  }, []);

  // Initialize on-device MediaPipe scene embedder once (non-blocking, safe fallback on error/timeout).
  useEffect(() => {
    const embedder = new OnDeviceSceneEmbedder();
    embedderRef.current = embedder;
    void embedder.init();
    return () => {
      embedder.close();
      embedderRef.current = null;
    };
  }, []);

  // Passive gyroscope / accelerometer listener to complement camera pixel stillness.
  useEffect(() => {
    function handleDeviceMotion(event: DeviceMotionEvent) {
      const accel = event.accelerationIncludingGravity;
      const rot = event.rotationRate;
      const ax = accel?.x ?? 0;
      const ay = accel?.y ?? 0;
      const az = accel?.z ?? 0;
      const rx = rot?.alpha ?? 0;
      const ry = rot?.beta ?? 0;
      const rz = rot?.gamma ?? 0;
      const combined = Math.hypot(ax, ay, az) + Math.hypot(rx, ry, rz) * 0.05;

      if (lastAccelMagRef.current !== null) {
        const delta = Math.abs(combined - lastAccelMagRef.current);
        if (delta > latestAccelDeltaRef.current) {
          latestAccelDeltaRef.current = delta;
        }
      }
      lastAccelMagRef.current = combined;
    }

    window.addEventListener('devicemotion', handleDeviceMotion);
    return () => {
      window.removeEventListener('devicemotion', handleDeviceMotion);
    };
  }, []);

  // Gently mention newly finished background finds in the bottom guidance panel when camera is idle.
  useEffect(() => {
    if (!latestCompletedFind) return;
    if (lastAnnouncedFindIdRef.current === latestCompletedFind.id) return;
    lastAnnouncedFindIdRef.current = latestCompletedFind.id;

    if (stageRef.current === 'scouting' && Date.now() >= guidanceLockedUntilRef.current) {
      setGuidanceHeading(`Added to List: ${latestCompletedFind.title}`);
      setGuidanceText(
        latestCompletedFind.coolnessScore > 0
          ? `Scored ${latestCompletedFind.coolnessScore} Coolness Points. Open Our Family's Treasure List anytime to read its story, or keep looking around.`
          : "Saved to your family list. Open Our Family's Treasure List anytime to read its story, or keep looking around."
      );
      guidanceLockedUntilRef.current = Date.now() + MIN_GUIDANCE_DWELL_MS;
    }
  }, [latestCompletedFind]);

  // Clear overlays whenever leaving live-box stages or when view is inactive.
  useEffect(() => {
    if (!isActive) {
      clearOverlayAndTracker();
      burstBufferRef.current.clear();
      return;
    }
    if (stage !== 'guide-closer' && stage !== 'tagged-live') {
      paintOverlay([], false);
    }
  }, [clearOverlayAndTracker, isActive, paintOverlay, stage]);

  const tagCandidateAndKeepHunting = useCallback(
    (
      candidate: ScoutCandidate,
      frame?: {
        dataUrl: string;
        sharpness: number;
        capturedAtMs?: number;
        smallGray?: Uint8Array;
        gray64?: Uint8Array;
        embedding?: Float32Array | null;
      }
    ) => {
      setErrorBanner(null);
      onClearBgErrorRef.current();

      const now = Date.now();
      let photoUrl = frame?.dataUrl || '';
      let photoSharpness = frame?.sharpness ?? 0;
      let photoCapturedAtMs = frame?.capturedAtMs ?? now;
      let smallGray = frame?.smallGray;
      let refGray64 = frame?.gray64 ?? null;

      if (!photoUrl) {
        const recentBuffered = burstBufferRef.current.getSharpest();
        const isFresh = Boolean(recentBuffered && now - recentBuffered.capturedAtMs <= 2_500);
        const bufferedDataUrl =
          isFresh && recentBuffered ? materializeFrameDataUrl(recentBuffered) : '';
        const liveGray = frameCaptureRef.current.sampleGray64FromVideo();
        const clean = frameCaptureRef.current.captureCleanFrame();
        if (bufferedDataUrl && recentBuffered && recentBuffered.sharpnessScore >= clean.sharpness) {
          photoUrl = bufferedDataUrl;
          photoSharpness = recentBuffered.sharpnessScore;
          photoCapturedAtMs = recentBuffered.capturedAtMs;
          smallGray = recentBuffered.smallGray;
          refGray64 = recentBuffered.gray64 ?? liveGray;
        } else if (clean.dataUrl) {
          photoUrl = clean.dataUrl;
          photoSharpness = clean.sharpness;
          photoCapturedAtMs = now;
          smallGray = clean.smallGray;
          refGray64 = liveGray;
        } else if (candidate.cropDataUrl) {
          photoUrl = candidate.cropDataUrl;
          photoSharpness = candidate.cropSharpness ?? 0;
          photoCapturedAtMs = now;
          refGray64 = liveGray;
        }
      }

      const baselineCanvas = frameCaptureRef.current.captureViewportCanvas(256);
      const baselineHash =
        smallGray && smallGray.length > 0
          ? computeScenePerceptualHash(smallGray)
          : baselineCanvas
            ? computeScenePerceptualHash(extractSmallGrayscale(baselineCanvas))
            : '';
      const baselineEmbedding =
        frame?.embedding !== undefined
          ? frame.embedding
          : baselineCanvas
            ? embedderRef.current?.embedCanvas(baselineCanvas) ?? null
            : null;

      const matchedId = candidate.matchedExistingTreasureId ?? null;
      const isAlreadyInFlight = queueRef.current.isInFlightJobId(matchedId);
      const existingSaved = matchedId
        ? treasuresRef.current.find((t) => t.id === matchedId) ?? null
        : null;

      let jobId: string | null = null;
      let matchedSavedId: string | null = null;
      let boxPillLabel = `${candidate.label} — Research Started`;
      let heading = `${candidate.label} — Research Started`;
      let text =
        candidate.needsCloserLook && candidate.closerHint
          ? `${candidate.closerHint} Researching its history in the background.`
          : 'Researching its history in the background. Point at another item whenever you are ready.';

      if (isAlreadyInFlight && matchedId) {
        jobId = matchedId;
      } else if (existingSaved) {
        matchedSavedId = existingSaved.id;
        if (photoUrl && photoSharpness > existingSaved.heroPhotoSharpness + 4) {
          if (activeTagRef.current?.jobId) {
            queueRef.current.flushPendingJob(activeTagRef.current.jobId);
          }
          jobId = queueRef.current.enqueue({
            user: userRef.current,
            house: houseRef.current,
            workingTitle: existingSaved.title,
            visualSummary: candidate.visualSummary || existingSaved.visualSummary,
            preliminarySummary: candidate.preliminarySummary || existingSaved.visualSummary,
            matchedExistingTreasureId: existingSaved.id,
            initialPhoto: { dataUrl: photoUrl, sharpness: photoSharpness, isDetail: false },
            photoOnly: true,
          });
          boxPillLabel = `${existingSaved.title} — Sharper Photo Added`;
          heading = `Updating Photo: ${existingSaved.title}`;
          text = 'Found a clearer picture for your family list. Keep looking around.';
        } else {
          boxPillLabel = `${existingSaved.title} — In Family List`;
          heading = `Already Found: ${existingSaved.title}`;
          const alreadyScoreText =
            existingSaved.coolnessScore > 0
              ? `Already in your list (${existingSaved.coolnessScore} Coolness Points).`
              : 'Already in your list.';
          text =
            candidate.needsCloserLook && candidate.closerHint
              ? `${alreadyScoreText} ${candidate.closerHint}`
              : `${alreadyScoreText} Point at another item to keep exploring.`;
        }
      } else if (photoUrl) {
        if (activeTagRef.current?.jobId) {
          queueRef.current.flushPendingJob(activeTagRef.current.jobId);
        }
        jobId = queueRef.current.enqueue({
          user: userRef.current,
          house: houseRef.current,
          workingTitle: candidate.label,
          visualSummary: candidate.visualSummary || candidate.label,
          preliminarySummary:
            candidate.preliminarySummary || candidate.visualSummary || candidate.label,
          matchedExistingTreasureId: null,
          initialPhoto: { dataUrl: photoUrl, sharpness: photoSharpness, isDetail: false },
          needsCloserLook: Boolean(candidate.needsCloserLook),
        });
      }

      activeTagRef.current = {
        jobId,
        matchedSavedId,
        candidate,
        taggedAtMs: now,
        baselineHash,
        baselineEmbedding,
        closeUpAdded: false,
      };
      burstBufferRef.current.clear();

      const liveGray = frameCaptureRef.current.sampleGray64FromVideo();
      const trackItems: TrackStartItem[] = [
        {
          id: 'tagged_primary',
          label: boxPillLabel,
          color: '#1E5638',
          box: candidate.box2d,
          isPrimary: true,
        },
      ];
      if (candidate.needsCloserLook && candidate.detailBox2d) {
        trackItems.push({
          id: 'tagged_detail',
          label: 'Closer Detail Spot',
          color: '#1B4D89',
          box: candidate.detailBox2d,
          isPrimary: false,
        });
      }

      let overlays: OverlayBox[] = [];
      if (refGray64) {
        const crumbs = breadcrumbsRef.current.getSince(photoCapturedAtMs);
        if (liveGray) crumbs.push(liveGray);
        const caughtUp = multiTrackerRef.current.startAndCatchUp(refGray64, trackItems, crumbs);
        if (!caughtUp.lostAll && caughtUp.boxes.length > 0) {
          overlays = caughtUp.boxes.map((b) => ({
            box: b.box,
            label: b.label,
            color: b.color,
            variant: b.id === 'tagged_detail' ? 'detail' : 'tagged',
          }));
          lastTrackerGrayRef.current = liveGray;
        } else {
          multiTrackerRef.current.clear();
        }
      } else if (liveGray) {
        multiTrackerRef.current.startAll(liveGray, trackItems);
        lastTrackerGrayRef.current = liveGray;
        overlays = trackItems.map((b) => ({
          box: b.box,
          label: b.label,
          color: b.color,
          variant: b.id === 'tagged_detail' ? 'detail' : 'tagged',
        }));
      }

      liveOverlayBoxesRef.current = overlays;
      paintOverlay(overlays, false);
      guidanceLockedUntilRef.current = now + MIN_GUIDANCE_DWELL_MS;
      pendingGuideResetRef.current = false;
      setStage('tagged-live');
      setGuidanceHeading(heading);
      setGuidanceText(text);
    },
    [paintOverlay]
  );

  const runScoutPass = useCallback(
    async (params: {
      scoutFrameUrl: string;
      fullFrameUrl: string;
      frameSharpness: number;
      frameCapturedAtMs: number;
      smallGray: Uint8Array;
      refGray64: Uint8Array;
      embedding: Float32Array | null;
      cropSnapshot: HTMLCanvasElement | null;
    }) => {
      const myToken = ++flowTokenRef.current;
      scoutInFlightRef.current = true;
      scoutStartedAtRef.current = Date.now();
      resetWatchdog();
      setErrorBanner(null);

      try {
        const result = await scoutRoomWithGemini(
          params.scoutFrameUrl,
          treasuresRef.current,
          queueRef.current.getInFlightCatalog()
        );
        if (flowTokenRef.current !== myToken) {
          clearScoutSceneMemory();
          return;
        }

        if (result.items.length === 0) {
          consecutiveEmptyScoutsRef.current += 1;
          if (consecutiveEmptyScoutsRef.current === 3) {
            logClientWarn(
              'repeated_empty_scout',
              '3 consecutive room scouts returned 0 items',
              { model: result.modelUsed, roomSummary: result.roomSummary }
            );
          }
        } else {
          consecutiveEmptyScoutsRef.current = 0;
        }

        const withCrops = result.items.map((item) => {
          let cropDataUrl = '';
          let cropSharpness = 0;
          if (params.cropSnapshot) {
            try {
              const cropped = cropNormalizedBoxWithSharpness(params.cropSnapshot, item.box2d, 0.14);
              cropDataUrl = cropped.dataUrl;
              cropSharpness = cropped.sharpness;
            } catch {
              cropDataUrl = '';
              cropSharpness = 0;
            }
          }
          return { ...item, cropDataUrl, cropSharpness };
        });

        setScoutCandidates(withCrops);

        const decision = classifyCandidateSelection(withCrops);
        if (decision.mode === 'auto-lock' && decision.primary) {
          tagCandidateAndKeepHunting(decision.primary, {
            dataUrl: params.fullFrameUrl,
            sharpness: params.frameSharpness,
            capturedAtMs: params.frameCapturedAtMs,
            smallGray: params.smallGray,
            gray64: params.refGray64,
            embedding: params.embedding,
          });
          return;
        }

        if (decision.mode === 'crop-picker') {
          clearOverlayAndTracker();
          setStage('crop-picker');
          setGuidanceHeading('Several Treasures Spotted Together');
          setGuidanceText(decision.guidanceText);
          return;
        }

        if (decision.mode === 'guide-closer' && decision.primary) {
          const primaryId = decision.primary.id;
          const ordered = [decision.primary, ...withCrops.filter((c) => c.id !== primaryId)];
          const liveGray = frameCaptureRef.current.sampleGray64FromVideo();
          const crumbs = breadcrumbsRef.current.getSince(params.frameCapturedAtMs);
          if (liveGray) crumbs.push(liveGray);

          const caughtUp = multiTrackerRef.current.startAndCatchUp(
            params.refGray64,
            ordered.map((c, idx) => ({
              id: c.id,
              label: c.label,
              color: '#8C3B20',
              box: c.box2d,
              isPrimary: idx === 0,
            })),
            crumbs
          );

          if (caughtUp.lostAll || caughtUp.boxes.length === 0) {
            clearOverlayAndTracker();
            clearScoutSceneMemory();
            setStage('scouting');
            return;
          }

          const candidateMap = new Map(ordered.map((c) => [c.id, c]));
          trackedCandidatesByIdRef.current = candidateMap;

          const orderedCaughtUp = [...caughtUp.boxes];
          const primaryIdx = orderedCaughtUp.findIndex((b) => b.id === primaryId);
          if (primaryIdx > 0) {
            const [primaryEntry] = orderedCaughtUp.splice(primaryIdx, 1);
            orderedCaughtUp.unshift(primaryEntry);
            trackedCandidateRef.current = decision.primary;
          } else if (primaryIdx === 0) {
            trackedCandidateRef.current = decision.primary;
          } else {
            orderedCaughtUp.sort((a, b) => getBoxAreaRatio(b.box) - getBoxAreaRatio(a.box));
            trackedCandidateRef.current =
              candidateMap.get(orderedCaughtUp[0].id) ?? decision.primary;
          }

          const overlays: OverlayBox[] = orderedCaughtUp.map((entry) => ({
            box: entry.box,
            label: entry.label,
            color: '#8C3B20',
            variant: 'guide',
          }));
          lastTrackerGrayRef.current = liveGray;
          liveOverlayBoxesRef.current = overlays;
          paintOverlay(overlays, true);

          guideCloserStartedAtRef.current = Date.now();
          pendingGuideResetRef.current = false;
          guidanceLockedUntilRef.current = Date.now() + MIN_GUIDANCE_DWELL_MS;
          setStage('guide-closer');
          setGuidanceHeading('Interesting Item Ahead');
          setGuidanceText(decision.guidanceText);
          return;
        }

        clearOverlayAndTracker();
        setStage('scouting');
        if (Date.now() >= guidanceLockedUntilRef.current) {
          setGuidanceHeading(INITIAL_GUIDE_HEADING);
          setGuidanceText(decision.guidanceText);
        }
      } catch (err) {
        if (flowTokenRef.current !== myToken) return;
        logClientError('runScoutPass', err, {
          stage: stageRef.current,
          houseId: houseRef.current.houseId,
          model: getActiveModelNames().stage2Coach,
        });
        recoverToScoutingOnError(
          'Could Not Check View',
          err,
          'We could not check this view yet. Please hold steady and try again.',
          false
        );
      } finally {
        if (flowTokenRef.current === myToken) {
          scoutInFlightRef.current = false;
          scoutStartedAtRef.current = 0;
        }
      }
    },
    [
      clearOverlayAndTracker,
      clearScoutSceneMemory,
      paintOverlay,
      recoverToScoutingOnError,
      resetWatchdog,
      tagCandidateAndKeepHunting,
    ]
  );

  // Real-time 140ms on-device 2D box tracker loop (stable across treasure updates).
  useEffect(() => {
    if (!isActive || (stage !== 'guide-closer' && stage !== 'tagged-live')) {
      return;
    }

    const handleLiveTrackLost = () => {
      clearOverlayAndTracker();
      clearScoutSceneMemory();
      pendingGuideResetRef.current = true;
      setStage('scouting');
      if (Date.now() >= guidanceLockedUntilRef.current) {
        setGuidanceHeading(INITIAL_GUIDE_HEADING);
        setGuidanceText(INITIAL_GUIDE_TEXT);
        pendingGuideResetRef.current = false;
      }
    };

    const trackerTimer = window.setInterval(() => {
      const gray64 = frameCaptureRef.current.sampleGray64FromVideo();
      if (!gray64) return;

      const trackerDelta = lastTrackerGrayRef.current
        ? computeFrameDelta(lastTrackerGrayRef.current, gray64)
        : 0;
      lastTrackerGrayRef.current = gray64;

      if (trackerDelta >= TRACKER_WHIP_PAN_DELTA) {
        handleLiveTrackLost();
        return;
      }
      if (!multiTrackerRef.current.isActive) return;

      const trackResult = multiTrackerRef.current.updateAll(gray64);
      if (trackResult.lostAll || trackResult.boxes.length === 0) {
        handleLiveTrackLost();
        return;
      }

      if (stageRef.current === 'tagged-live') {
        const activeTag = activeTagRef.current;
        const primaryLabel = activeTag?.closeUpAdded
          ? `${activeTag.candidate.label} — Close-Up Added`
          : undefined;
        const filteredBoxes = activeTag?.closeUpAdded
          ? trackResult.boxes.filter((b) => b.id !== 'tagged_detail')
          : trackResult.boxes;

        const nextOverlays: OverlayBox[] = filteredBoxes.map((entry) => ({
          box: entry.box,
          label: entry.id === 'tagged_primary' && primaryLabel ? primaryLabel : entry.label,
          color: entry.color,
          variant: entry.id === 'tagged_detail' ? 'detail' : 'tagged',
        }));
        liveOverlayBoxesRef.current = nextOverlays;
        paintOverlay(nextOverlays, false);
        return;
      }

      const currentPrimaryId = trackedCandidateRef.current?.id;
      const orderedTracked = [...trackResult.boxes];
      const primaryIdx = currentPrimaryId
        ? orderedTracked.findIndex((b) => b.id === currentPrimaryId)
        : orderedTracked.findIndex((b) => b.isPrimary);

      if (primaryIdx > 0) {
        const [primaryItem] = orderedTracked.splice(primaryIdx, 1);
        orderedTracked.unshift(primaryItem);
      } else if (primaryIdx === -1) {
        orderedTracked.sort((a, b) => getBoxAreaRatio(b.box) - getBoxAreaRatio(a.box));
        const promoted = trackedCandidatesByIdRef.current.get(orderedTracked[0].id);
        if (promoted) trackedCandidateRef.current = promoted;
      }

      const nextOverlays: OverlayBox[] = orderedTracked.map((entry) => ({
        box: entry.box,
        label: entry.label,
        color: entry.color,
        variant: 'guide',
      }));
      liveOverlayBoxesRef.current = nextOverlays;
      paintOverlay(nextOverlays, true);

      const primaryTracked = orderedTracked[0];
      if (
        trackedCandidateRef.current &&
        primaryTracked &&
        primaryTracked.confidence >= 0.58 &&
        getBoxAreaRatio(primaryTracked.box) >= 0.28 &&
        Date.now() - guideCloserStartedAtRef.current >= MIN_GUIDE_BOX_LOCK_MS
      ) {
        tagCandidateAndKeepHunting({
          ...trackedCandidateRef.current,
          box2d: primaryTracked.box,
        });
      }
    }, 140);

    return () => window.clearInterval(trackerTimer);
  }, [clearOverlayAndTracker, clearScoutSceneMemory, isActive, paintOverlay, stage, tagCandidateAndKeepHunting]);

  // Persistent Stage 0 sampling loop (360ms): never tears down on treasure saves or stage transitions.
  useEffect(() => {
    if (!isActive) {
      return;
    }

    lastSampleTickAtRef.current = Date.now();
    consecutiveNullFramesRef.current = 0;

    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      const currentStage = stageRef.current;
      if (currentStage === 'outside-house-blocked' || currentStage === 'crop-picker') {
        return;
      }

      const tickNow = Date.now();
      const jumpedAcrossSleep = didTimerJumpAcrossSleep(lastSampleTickAtRef.current, tickNow);
      lastSampleTickAtRef.current = tickNow;
      if (jumpedAcrossSleep) {
        wakeAndResetScanStateAfterSleep();
        ensureCameraHealthyRef.current?.('timer_sleep_gap', { forceRestart: true });
        return;
      }

      const gray64 = frameCaptureRef.current.sampleGray64FromVideo();
      if (!gray64) {
        consecutiveNullFramesRef.current += 1;
        if (consecutiveNullFramesRef.current >= 4) {
          consecutiveNullFramesRef.current = 0;
          ensureCameraHealthyRef.current?.('null_frames');
        }
        return;
      }
      consecutiveNullFramesRef.current = 0;
      breadcrumbsRef.current.push(tickNow, gray64);

      const delta = lastGrayRef.current ? computeFrameDelta(lastGrayRef.current, gray64) : 12;
      lastGrayRef.current = gray64;

      const accelDelta = latestAccelDeltaRef.current;
      latestAccelDeltaRef.current = 0;

      const restStatus = restDetectorRef.current.update(delta, tickNow, accelDelta);
      if (restStatus.justPaused) {
        clearOverlayAndTracker();
        setStage('idle-resting');
        setGuidanceHeading('Paused While Phone Is Resting');
        setGuidanceText(
          'Your phone stayed still for over a minute, so scanning paused to save usage. Pick up the phone to keep looking.'
        );
        return;
      }
      if (restStatus.justWoke) {
        resetWatchdog();
        guidanceLockedUntilRef.current = 0;
        clearScoutSceneMemory();
        setStage('scouting');
        setGuidanceHeading(INITIAL_GUIDE_HEADING);
        setGuidanceText(INITIAL_GUIDE_TEXT);
      }
      if (restStatus.isResting) return;

      const now = Date.now();
      if (
        pendingGuideResetRef.current &&
        stageRef.current === 'scouting' &&
        now >= guidanceLockedUntilRef.current
      ) {
        pendingGuideResetRef.current = false;
        setGuidanceHeading(INITIAL_GUIDE_HEADING);
        setGuidanceText(INITIAL_GUIDE_TEXT);
      }

      // Non-blocking lean-in close-up capture while an item is tagged on the live camera.
      if (stageRef.current === 'tagged-live' && activeTagRef.current) {
        const tag = activeTagRef.current;
        const elapsed = now - tag.taggedAtMs;

        if (!tag.closeUpAdded && elapsed >= MIN_LEAN_IN_AFTER_TAG_MS) {
          if (delta < 20) {
            const probe = frameCaptureRef.current.sampleSharpness320();
            if (probe && probe.sharpness >= MIN_CLOSEUP_SHARPNESS) {
              const entry = {
                getDataUrl: () => frameCaptureRef.current.encodeBestFrameJpeg(),
                sharpnessScore: probe.sharpness,
                capturedAtMs: now,
                smallGray: probe.smallGray,
                gray64,
              };
              burstBufferRef.current.push(entry);
              if (burstBufferRef.current.getSharpest() === entry) {
                frameCaptureRef.current.drawBestFrame960();
              }
            }
          } else if (delta >= 28) {
            burstBufferRef.current.clear();
          }

          if (burstBufferRef.current.size >= 2) {
            const best = burstBufferRef.current.getSharpest();
            if (best) {
              const hash = computeScenePerceptualHash(best.smallGray);
              const hashDist = sceneHashDistance(hash, tag.baselineHash);
              const currentCanvas = frameCaptureRef.current.captureViewportCanvas(256);
              const currentEmb = currentCanvas
                ? embedderRef.current?.embedCanvas(currentCanvas) ?? null
                : null;
              const hasBothEmbeddings = Boolean(currentEmb) && Boolean(tag.baselineEmbedding);
              const movedCloser = hasBothEmbeddings
                ? (embedderRef.current?.cosineSimilarity(currentEmb, tag.baselineEmbedding) ?? 1) <
                  0.93
                : hashDist >= 5;

              if (movedCloser) {
                const bestDataUrl = materializeFrameDataUrl(best);
                if (!bestDataUrl) return;
                tag.closeUpAdded = true;
                burstBufferRef.current.clear();

                const detailPhoto = {
                  dataUrl: bestDataUrl,
                  sharpness: best.sharpnessScore,
                  isDetail: true,
                };
                if (tag.jobId) {
                  queueRef.current.attachCloseUpPhoto(tag.jobId, detailPhoto);
                } else if (tag.matchedSavedId) {
                  tag.jobId = queueRef.current.enqueue({
                    user: userRef.current,
                    house: houseRef.current,
                    workingTitle: tag.candidate.label,
                    visualSummary: tag.candidate.visualSummary || tag.candidate.label,
                    preliminarySummary:
                      tag.candidate.preliminarySummary ||
                      tag.candidate.visualSummary ||
                      tag.candidate.label,
                    matchedExistingTreasureId: tag.matchedSavedId,
                    initialPhoto: detailPhoto,
                  });
                }

                const updatedOverlays = liveOverlayBoxesRef.current
                  .filter((b) => b.variant !== 'detail')
                  .map((b) => ({
                    ...b,
                    label: `${tag.candidate.label} — Close-Up Added`,
                  }));
                liveOverlayBoxesRef.current = updatedOverlays;
                paintOverlay(updatedOverlays, false);

                guidanceLockedUntilRef.current = now + MIN_GUIDANCE_DWELL_MS;
                setGuidanceHeading(`Close-Up Added: ${tag.candidate.label}`);
                setGuidanceText(
                  'Got that closer detail picture. Point your camera at the next item whenever you are ready.'
                );
              }
            }
          }
        }

        if (
          delta < 20 &&
          ((tag.closeUpAdded && now - tag.taggedAtMs >= 2_500) ||
            (!tag.candidate.needsCloserLook && now - tag.taggedAtMs >= 3_200) ||
            now - tag.taggedAtMs >= 9_000)
        ) {
          const checkCanvas = frameCaptureRef.current.captureViewportCanvas(256);
          const checkEmb = checkCanvas
            ? embedderRef.current?.embedCanvas(checkCanvas) ?? null
            : null;
          const checkHash = checkCanvas
            ? computeScenePerceptualHash(extractSmallGrayscale(checkCanvas))
            : '';
          const pannedToDifferentObject =
            checkEmb && tag.baselineEmbedding
              ? (embedderRef.current?.cosineSimilarity(checkEmb, tag.baselineEmbedding) ?? 1) < 0.80
              : Boolean(
                  checkHash && tag.baselineHash && sceneHashDistance(checkHash, tag.baselineHash) >= 12
                );

          if (pannedToDifferentObject) {
            clearOverlayAndTracker();
            clearScoutSceneMemory();
            setStage('scouting');
          }
        }
        return;
      }

      // Safety backstop in case an AI request never resolves despite SDK/AbortSignal timeouts.
      if (
        scoutInFlightRef.current &&
        scoutStartedAtRef.current > 0 &&
        now - scoutStartedAtRef.current > 28_000
      ) {
        logClientWarn('scout_inflight_forced_reset', 'In-flight scout exceeded 28s; forcing recovery', {
          elapsedMs: now - scoutStartedAtRef.current,
          stage: stageRef.current,
        });
        flowTokenRef.current += 1;
        scoutInFlightRef.current = false;
        scoutStartedAtRef.current = 0;
        clearScoutSceneMemory();
        resetWatchdog();
      }

      if (stageRef.current === 'scouting' && !scoutInFlightRef.current) {
        const wd = watchdogRef.current;
        wd.ticks += 1;
        wd.minDelta = Math.min(wd.minDelta, delta);
        wd.maxDelta = Math.max(wd.maxDelta, delta);
        wd.lastDelta = delta;

        if (now - wd.startedAt >= 15_000) {
          const video = videoRef.current;
          logClientWarn('scout_stall_watchdog', '15s in scouting without triggering AI scout', {
            ticks: wd.ticks,
            minDelta: Number.isFinite(wd.minDelta) ? Math.round(wd.minDelta * 10) / 10 : -1,
            maxDelta: Math.round(wd.maxDelta * 10) / 10,
            lastDelta: Math.round(wd.lastDelta * 10) / 10,
            bufferSize: burstBufferRef.current.size,
            readyState: video?.readyState ?? -1,
            videoSize: `${video?.videoWidth ?? 0}x${video?.videoHeight ?? 0}`,
          });
          if (!video || video.readyState < 2 || video.videoWidth === 0) {
            ensureCameraHealthyRef.current?.('watchdog_video_not_ready');
          }
          resetWatchdog();
        }
      }

      if (delta < 22) {
        const probe = frameCaptureRef.current.sampleSharpness320();
        if (probe && probe.sharpness >= MIN_SCOUT_SHARPNESS) {
          const entry = {
            getDataUrl: () => frameCaptureRef.current.encodeBestFrameJpeg(),
            sharpnessScore: probe.sharpness,
            capturedAtMs: now,
            smallGray: probe.smallGray,
            gray64,
          };
          burstBufferRef.current.push(entry);
          if (burstBufferRef.current.getSharpest() === entry) {
            frameCaptureRef.current.drawBestFrame960();
          }
        }
      } else if (delta >= 28) {
        burstBufferRef.current.clear();
      }

      if (
        !scoutInFlightRef.current &&
        burstBufferRef.current.size >= 2 &&
        now - lastScoutAtRef.current > SCOUT_COOLDOWN_MS &&
        (stageRef.current !== 'guide-closer' || now - guideCloserStartedAtRef.current >= 1_600)
      ) {
        const best = burstBufferRef.current.getSharpest();
        if (!best) return;

        const refGray = best.gray64 ?? gray64;
        const detailScore = computeVisualDetailScore(refGray, TRACKER_GRID_SIZE, TRACKER_GRID_SIZE);
        if (detailScore < MIN_VISUAL_DETAIL_SCORE || best.sharpnessScore < MIN_SCOUT_SHARPNESS) {
          burstBufferRef.current.clear();
          return;
        }

        const hash = computeScenePerceptualHash(best.smallGray);
        const embedCanvas = frameCaptureRef.current.captureViewportCanvas(256);
        const embedding = embedCanvas
          ? embedderRef.current?.embedCanvas(embedCanvas) ?? null
          : null;

        const simThreshold = stageRef.current === 'guide-closer' ? 0.92 : 0.90;
        const hashThreshold = stageRef.current === 'guide-closer' ? 5 : 6;

        let isNewScene: boolean;
        if (embedding && lastScoutEmbeddingRef.current) {
          const sim =
            embedderRef.current?.cosineSimilarity(embedding, lastScoutEmbeddingRef.current) ?? 0;
          isNewScene = sim < simThreshold;
        } else {
          isNewScene = sceneHashDistance(hash, lastScoutHashRef.current) >= hashThreshold;
        }

        const shouldRetryEmptyScout =
          stageRef.current === 'scouting' &&
          !isNewScene &&
          consecutiveEmptyScoutsRef.current === 1 &&
          (delta >= 0.35 || accelDelta >= 0.08) &&
          now - lastScoutAtRef.current >= EMPTY_SCOUT_RETRY_MS;

        if (isNewScene) {
          consecutiveEmptyScoutsRef.current = 0;
        }

        if (isNewScene || shouldRetryEmptyScout) {
          const fullFrameUrl = materializeFrameDataUrl(best);
          if (!fullFrameUrl) return;
          const { scoutFrameUrl: derivedScout, cropSnapshot } =
            frameCaptureRef.current.buildScoutFrameAndCropFromBest();
          const scoutFrameUrl = derivedScout || fullFrameUrl;

          lastScoutHashRef.current = hash;
          lastScoutEmbeddingRef.current = embedding;
          lastScoutAtRef.current = now;
          burstBufferRef.current.clear();

          void runScoutPass({
            scoutFrameUrl,
            fullFrameUrl,
            frameSharpness: best.sharpnessScore,
            frameCapturedAtMs: best.capturedAtMs,
            smallGray: best.smallGray,
            refGray64: refGray,
            embedding,
            cropSnapshot,
          });
        }
      }
    }, SAMPLE_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [
    clearOverlayAndTracker,
    clearScoutSceneMemory,
    ensureCameraHealthyRef,
    isActive,
    paintOverlay,
    resetWatchdog,
    runScoutPass,
    videoRef,
    wakeAndResetScanStateAfterSleep,
  ]);

  const handleSelectCropCandidate = useCallback(
    (candidate: ScoutCandidate) => {
      tagCandidateAndKeepHunting(
        candidate,
        candidate.cropDataUrl
          ? { dataUrl: candidate.cropDataUrl, sharpness: candidate.cropSharpness ?? 0 }
          : undefined
      );
    },
    [tagCandidateAndKeepHunting]
  );

  const handleSkipCropPicker = useCallback(() => {
    flowTokenRef.current += 1;
    setScoutCandidates([]);
    clearScoutSceneMemory();
    guidanceLockedUntilRef.current = 0;
    clearOverlayAndTracker();
    resetWatchdog();
    setStage('scouting');
    setGuidanceHeading(INITIAL_GUIDE_HEADING);
    setGuidanceText('Point your camera at another spot in the room.');
  }, [clearOverlayAndTracker, clearScoutSceneMemory, resetWatchdog]);

  const repaintCurrentOverlays = useCallback(() => {
    if (liveOverlayBoxesRef.current.length > 0) {
      paintOverlay(liveOverlayBoxesRef.current, stageRef.current === 'guide-closer');
    }
  }, [paintOverlay]);

  return {
    stage,
    guidanceHeading,
    guidanceText,
    scoutCandidates,
    errorBanner,
    handlePageHiddenReset,
    wakeAndResetScanStateAfterSleep,
    handleProximityBlocked,
    handleProximityAllowed,
    handleProximityError,
    handleSelectCropCandidate,
    handleSkipCropPicker,
    repaintCurrentOverlays,
  };
}
