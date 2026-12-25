import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type {
  ActiveFocusContext,
  BoundingBox2D,
  CapturedPreviewPhoto,
  CompletedFindSummary,
  FloatingWorldTag,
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
import { TRACKER_GRID_SIZE, useFrameCapture } from './useFrameCapture';

const MIN_GUIDANCE_DWELL_MS = 7_500;
const MIN_GUIDE_BOX_LOCK_MS = 750;
const SCOUT_COOLDOWN_MS = 1_350;
const EMPTY_SCOUT_RETRY_MS = 6_000;
const SAMPLE_INTERVAL_MS = 360;
const TRACKER_WHIP_PAN_DELTA = 32;
const MIN_SCOUT_SHARPNESS = 20;
const ACTIVE_FOCUS_TTL_MS = 45_000;
const MAX_FOCUS_CLUSTER_PHOTOS = 6;

export const INITIAL_GUIDE_HEADING = 'Looking Around the Room';
export const INITIAL_GUIDE_TEXT =
  'Point your camera steadily at a shelf, wall, drawer, or piece of furniture to spot hidden history around you.';

interface ActiveFocusSession {
  jobId: string | null;
  matchedSavedId: string | null;
  candidate: ScoutCandidate;
  referenceScoutFrameUrl: string;
  capturedHashes: string[];
  bestOverviewSharpness: number;
  photos: CapturedPreviewPhoto[];
  startedAtMs: number;
  lastUpdatedAtMs: number;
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
  onClearBackgroundError: () => void;
}

function boxesDifferBeyondEpsilon(a: BoundingBox2D, b: BoundingBox2D, eps: number = 8): boolean {
  return (
    Math.abs(a[0] - b[0]) >= eps ||
    Math.abs(a[1] - b[1]) >= eps ||
    Math.abs(a[2] - b[2]) >= eps ||
    Math.abs(a[3] - b[3]) >= eps
  );
}

/**
 * Owns the seamless Exploring <-> Focusing "magic glasses" loop:
 * - Stage 0 sampling loop (360ms) + 140ms local 2D box tracker keep floating tags anchored on live objects.
 * - Active Focus survives hand/camera shake without amnesia so reaching out to lift and flip an item over
 *   links the underside or closer view automatically via multimodal Gemini comparison.
 * - Pulling back wide or aiming at a new item glides straight back to Exploring with zero trap modes.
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
  const consecutiveEmptyScoutsRef = useRef<number>(0);

  const guidanceLockedUntilRef = useRef<number>(0);
  const guideCloserStartedAtRef = useRef<number>(0);
  const pendingGuideResetRef = useRef<boolean>(false);
  const liveOverlayBoxesRef = useRef<OverlayBox[]>([]);
  const showPrimaryArrowRef = useRef<boolean>(false);
  const trackedCandidateRef = useRef<ScoutCandidate | null>(null);
  const trackedCandidatesByIdRef = useRef<Map<string, ScoutCandidate>>(new Map());
  const activeFocusRef = useRef<ActiveFocusSession | null>(null);
  const lastAnnouncedFindIdRef = useRef<string | null>(null);

  const lastAccelMagRef = useRef<number | null>(null);
  const latestAccelDeltaRef = useRef<number>(0);
  const flowTokenRef = useRef<number>(0);

  const [stage, setStage] = useState<HuntStage>('scouting');
  const stageRef = useRef<HuntStage>('scouting');
  stageRef.current = stage;
  const [guidanceHeading, setGuidanceHeading] = useState(INITIAL_GUIDE_HEADING);
  const [guidanceText, setGuidanceText] = useState(INITIAL_GUIDE_TEXT);
  const [scoutCandidates, setScoutCandidates] = useState<ScoutCandidate[]>([]);
  const [capturedPhotos, setCapturedPhotos] = useState<CapturedPreviewPhoto[]>([]);
  const [floatingTags, setFloatingTags] = useState<FloatingWorldTag[]>([]);
  const floatingTagsRef = useRef<FloatingWorldTag[]>([]);
  floatingTagsRef.current = floatingTags;
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const paintOverlay = useCallback(
    (boxes: OverlayBox[], showArrow: boolean) => {
      showPrimaryArrowRef.current = showArrow;
      paintOverlayToCanvas(canvasRef.current, boxes, showArrow);
    },
    [canvasRef]
  );

  const clearScoutSceneMemory = useCallback(() => {
    lastScoutHashRef.current = '';
    lastScoutEmbeddingRef.current = null;
    lastScoutAtRef.current = 0;
  }, []);

  /**
   * Clears only live 2D tracking boxes on the viewfinder while preserving `activeFocusRef`
   * so hand shake while picking up and flipping an object never causes camera-shake amnesia.
   */
  const clearLiveBoxesOnly = useCallback(() => {
    multiTrackerRef.current.clear();
    lastTrackerGrayRef.current = null;
    liveOverlayBoxesRef.current = [];
    trackedCandidateRef.current = null;
    trackedCandidatesByIdRef.current.clear();
    setFloatingTags([]);
    paintOverlay([], false);
  }, [paintOverlay]);

  const releaseActiveFocus = useCallback(() => {
    if (activeFocusRef.current?.jobId) {
      queueRef.current.flushPendingJob(activeFocusRef.current.jobId);
    }
    activeFocusRef.current = null;
    setCapturedPhotos([]);
  }, []);

  const clearAllTrackingAndFocus = useCallback(() => {
    releaseActiveFocus();
    clearLiveBoxesOnly();
  }, [clearLiveBoxesOnly, releaseActiveFocus]);

  const resolveSavedTreasureForId = useCallback(
    (id: string | null | undefined): TreasureRecord | null => {
      if (!id) return null;
      const direct = treasuresRef.current.find((t) => t.id === id);
      if (direct) return direct;
      const mappedId = queueRef.current.getSavedTreasureId(id);
      if (!mappedId) return null;
      return treasuresRef.current.find((t) => t.id === mappedId) ?? null;
    },
    []
  );

  const describeCandidateWorldTag = useCallback(
    (
      candidate: ScoutCandidate,
      box: BoundingBox2D,
      focus: ActiveFocusSession | null
    ): { tag: FloatingWorldTag; overlay: OverlayBox } => {
      const matchedId = candidate.matchedExistingTreasureId ?? null;
      const matchesActiveFocus =
        Boolean(focus) &&
        (candidate.id === focus!.candidate.id ||
          (Boolean(matchedId) &&
            (matchedId === focus!.jobId || matchedId === focus!.matchedSavedId)));

      if (matchesActiveFocus && focus) {
        const sublabel =
          focus.photos.length > 1
            ? `${focus.photos.length} pictures captured`
            : 'Captured · Looking up story';
        return {
          tag: {
            id: candidate.id,
            label: focus.candidate.label,
            sublabel,
            box2d: box,
            status: 'focusing',
            candidate,
          },
          overlay: {
            box,
            label: focus.candidate.label,
            color: '#1E5638',
            variant: 'tagged',
            hideLabelPill: true,
          },
        };
      }

      const saved = resolveSavedTreasureForId(matchedId);
      if (saved) {
        const rankPrefix = saved.houseRank ? `#${saved.houseRank} · ` : '';
        return {
          tag: {
            id: candidate.id,
            label: saved.title,
            sublabel: `${rankPrefix}${saved.coolnessScore} Coolness Points`,
            box2d: box,
            status: 'completed',
            coolnessScore: saved.coolnessScore,
            houseRank: saved.houseRank,
            candidate,
          },
          overlay: {
            box,
            label: saved.title,
            color: '#1E5638',
            variant: 'tagged',
            hideLabelPill: true,
          },
        };
      }

      if (matchedId && queueRef.current.isInFlightJobId(matchedId)) {
        return {
          tag: {
            id: candidate.id,
            label: candidate.label,
            sublabel: 'Looking up story...',
            box2d: box,
            status: 'researching',
            candidate,
          },
          overlay: {
            box,
            label: candidate.label,
            color: '#1E5638',
            variant: 'tagged',
            hideLabelPill: true,
          },
        };
      }

      return {
        tag: {
          id: candidate.id,
          label: candidate.label,
          sublabel: 'Move closer or touch',
          box2d: box,
          status: 'unexplored',
          candidate,
        },
        overlay: {
          box,
          label: candidate.label,
          color: '#8C3B20',
          variant: 'guide',
          hideLabelPill: true,
        },
      };
    },
    [resolveSavedTreasureForId]
  );

  // Live-bloom any visible floating tags when background research finishes saving a treasure.
  useEffect(() => {
    if (floatingTagsRef.current.length === 0) return;
    let changed = false;
    const nextTags = floatingTagsRef.current.map((tag) => {
      if (!tag.candidate) return tag;
      const { tag: refreshed } = describeCandidateWorldTag(
        tag.candidate,
        tag.box2d,
        activeFocusRef.current
      );
      if (
        refreshed.status !== tag.status ||
        refreshed.sublabel !== tag.sublabel ||
        refreshed.label !== tag.label ||
        refreshed.coolnessScore !== tag.coolnessScore ||
        refreshed.houseRank !== tag.houseRank
      ) {
        changed = true;
        return refreshed;
      }
      return tag;
    });
    if (changed) {
      setFloatingTags(nextTags);
    }
  }, [describeCandidateWorldTag, treasures]);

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
      clearAllTrackingAndFocus();
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
    }
  }, [clearAllTrackingAndFocus]);

  const wakeAndResetScanStateAfterSleep = useCallback(() => {
    restDetectorRef.current.reset(Date.now());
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
      guidanceLockedUntilRef.current = 0;
      pendingGuideResetRef.current = false;
      clearScoutSceneMemory();
      clearAllTrackingAndFocus();
      setStage('scouting');
      setGuidanceHeading(INITIAL_GUIDE_HEADING);
      setGuidanceText(INITIAL_GUIDE_TEXT);
    } else if (currentStage === 'scouting' && scoutInFlightRef.current) {
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
      clearScoutSceneMemory();
    }
  }, [clearAllTrackingAndFocus, clearScoutSceneMemory]);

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
        setStage('scouting');
      }
    },
    []
  );

  // Proximity callback bridges
  const handleProximityBlocked = useCallback(
    (distanceMeters: number, maxRadiusMeters: number = 150) => {
      setErrorBanner(null);
      clearAllTrackingAndFocus();
      setStage('outside-house-blocked');
      setGuidanceHeading('Outside the Family House Area');
      setGuidanceText(
        `You are about ${distanceMeters} meters from ${houseRef.current.nickname}. Scanning new items only works within ${maxRadiusMeters} meters of the house, so nobody can peek at a neighbor's things.`
      );
    },
    [clearAllTrackingAndFocus]
  );

  const handleProximityAllowed = useCallback(() => {
    setErrorBanner(null);
    setStage((prev) => {
      if (prev === 'outside-house-blocked') {
        setGuidanceHeading('Back Inside the Family House');
        setGuidanceText('Location confirmed. Ready to look around for hidden history.');
        return 'scouting';
      }
      return prev;
    });
  }, []);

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

  // Gently mention newly finished background finds when Exploring without an active item focus.
  useEffect(() => {
    if (!latestCompletedFind) return;
    if (lastAnnouncedFindIdRef.current === latestCompletedFind.id) return;
    lastAnnouncedFindIdRef.current = latestCompletedFind.id;

    if (!activeFocusRef.current && Date.now() >= guidanceLockedUntilRef.current) {
      setGuidanceHeading(
        `Saved: ${latestCompletedFind.title} (${latestCompletedFind.coolnessScore} Coolness Points)`
      );
      setGuidanceText('Open History List anytime to read its story, or keep looking around.');
      guidanceLockedUntilRef.current = Date.now() + MIN_GUIDANCE_DWELL_MS;
    }
  }, [latestCompletedFind]);

  // Clear overlays when view becomes inactive.
  useEffect(() => {
    if (!isActive) {
      clearAllTrackingAndFocus();
      burstBufferRef.current.clear();
    }
  }, [clearAllTrackingAndFocus, isActive]);

  const startLiveTrackingForCandidates = useCallback(
    (
      candidates: ScoutCandidate[],
      refGray64: Uint8Array | null,
      frameCapturedAtMs: number,
      showArrowToPrimary: boolean,
      detailSpot?: { box: BoundingBox2D } | null
    ) => {
      if (candidates.length === 0) {
        clearLiveBoxesOnly();
        return;
      }

      const candidateMap = new Map<string, ScoutCandidate>();
      const trackItems: TrackStartItem[] = [];
      for (const [idx, c] of candidates.entries()) {
        candidateMap.set(c.id, c);
        const { overlay } = describeCandidateWorldTag(c, c.box2d, activeFocusRef.current);
        trackItems.push({
          id: c.id,
          label: overlay.label,
          color: overlay.color,
          box: c.box2d,
          isPrimary: idx === 0,
        });
      }
      if (detailSpot?.box) {
        trackItems.push({
          id: '__detail_spot__',
          label: 'Closer Detail Spot',
          color: '#1B4D89',
          box: detailSpot.box,
          isPrimary: false,
        });
      }

      const liveGray = frameCaptureRef.current.sampleGray64FromVideo();
      let activeBoxes: Array<{ id: string; box: BoundingBox2D }> = [];

      if (refGray64) {
        const crumbs = breadcrumbsRef.current.getSince(frameCapturedAtMs);
        if (liveGray) crumbs.push(liveGray);
        const caughtUp = multiTrackerRef.current.startAndCatchUp(refGray64, trackItems, crumbs);
        if (!caughtUp.lostAll && caughtUp.boxes.length > 0) {
          activeBoxes = caughtUp.boxes.map((b) => ({ id: b.id, box: b.box }));
          lastTrackerGrayRef.current = liveGray;
        } else {
          multiTrackerRef.current.clear();
        }
      } else if (liveGray) {
        multiTrackerRef.current.startAll(liveGray, trackItems);
        lastTrackerGrayRef.current = liveGray;
        activeBoxes = trackItems.map((b) => ({ id: b.id, box: b.box }));
      }

      if (activeBoxes.length === 0) {
        clearLiveBoxesOnly();
        return;
      }

      trackedCandidatesByIdRef.current = candidateMap;
      const firstCandBox = activeBoxes.find((b) => candidateMap.has(b.id));
      trackedCandidateRef.current = firstCandBox
        ? candidateMap.get(firstCandBox.id) ?? candidates[0]
        : candidates[0];

      const overlays: OverlayBox[] = [];
      const nextTags: FloatingWorldTag[] = [];
      for (const entry of activeBoxes) {
        if (entry.id === '__detail_spot__') {
          overlays.push({
            box: entry.box,
            label: 'Closer Detail Spot',
            color: '#1B4D89',
            variant: 'detail',
            hideLabelPill: false,
          });
          continue;
        }
        const cand = candidateMap.get(entry.id);
        if (!cand) continue;
        const { tag, overlay } = describeCandidateWorldTag(
          cand,
          entry.box,
          activeFocusRef.current
        );
        overlays.push(overlay);
        nextTags.push(tag);
      }

      liveOverlayBoxesRef.current = overlays;
      setFloatingTags(nextTags);
      paintOverlay(overlays, showArrowToPrimary);
    },
    [clearLiveBoxesOnly, describeCandidateWorldTag, paintOverlay]
  );

  /**
   * Transitions smoothly into Focusing on a specific item (either hands-free when leaning in,
   * or by touching its floating world tag on a shelf/drawer). Captures Still #1, surfaces its
   * crisp thumbnail immediately, kicks off background research, and prepares multimodal mind-reading.
   */
  const focusOnCandidate = useCallback(
    (
      candidate: ScoutCandidate,
      frame?: {
        dataUrl: string;
        scoutFrameUrl?: string;
        sharpness: number;
        capturedAtMs?: number;
        smallGray?: Uint8Array;
        gray64?: Uint8Array;
      }
    ) => {
      setErrorBanner(null);
      onClearBgErrorRef.current();

      const now = Date.now();
      const boxArea = getBoxAreaRatio(candidate.box2d);
      const preferCropForSmallDistantTap =
        boxArea < 0.20 && Boolean(candidate.cropDataUrl);

      let photoUrl = preferCropForSmallDistantTap
        ? candidate.cropDataUrl!
        : frame?.dataUrl || '';
      let photoSharpness = preferCropForSmallDistantTap
        ? candidate.cropSharpness ?? frame?.sharpness ?? 0
        : frame?.sharpness ?? 0;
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

      const referenceScoutFrameUrl =
        (preferCropForSmallDistantTap ? candidate.cropDataUrl : frame?.scoutFrameUrl) ||
        photoUrl;

      const baselineCanvas =
        !smallGray || smallGray.length === 0
          ? frameCaptureRef.current.captureViewportCanvas(256)
          : null;
      const initialHash =
        smallGray && smallGray.length > 0
          ? computeScenePerceptualHash(smallGray)
          : baselineCanvas
            ? computeScenePerceptualHash(extractSmallGrayscale(baselineCanvas))
            : '';

      const matchedId = candidate.matchedExistingTreasureId ?? null;
      const isAlreadyInFlight = queueRef.current.isInFlightJobId(matchedId);
      const existingSaved = resolveSavedTreasureForId(matchedId);

      let jobId: string | null = null;
      let matchedSavedId: string | null = null;
      let heading = `Captured: ${candidate.label}`;
      let text =
        candidate.needsCloserLook && candidate.closerHint
          ? candidate.closerHint
          : 'Looking up its history in the background. Flip or move closer for another angle, or point at your next find.';

      if (isAlreadyInFlight && matchedId) {
        jobId = matchedId;
      } else if (existingSaved) {
        matchedSavedId = existingSaved.id;
        if (photoUrl && photoSharpness > existingSaved.heroPhotoSharpness + 4) {
          releaseActiveFocus();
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
          heading = `Clearer Picture Saved: ${existingSaved.title}`;
          text =
            candidate.needsCloserLook && candidate.closerHint
              ? candidate.closerHint
              : 'Flip or lean closer to add any maker marks, or point at another item.';
        } else {
          heading = `Focusing on ${existingSaved.title}`;
          text =
            candidate.needsCloserLook && candidate.closerHint
              ? candidate.closerHint
              : 'Flip it over or move close to add a stamp or label picture, or point at another item.';
        }
      } else if (photoUrl) {
        releaseActiveFocus();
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

      const firstPreview: CapturedPreviewPhoto[] = photoUrl
        ? [
            {
              id: `shot_${now}_1`,
              dataUrl: photoUrl,
              label: existingSaved ? existingSaved.title : candidate.label,
              isDetail: false,
            },
          ]
        : [];

      const focusSession: ActiveFocusSession = {
        jobId,
        matchedSavedId,
        candidate: existingSaved ? { ...candidate, label: existingSaved.title } : candidate,
        referenceScoutFrameUrl,
        capturedHashes: initialHash ? [initialHash] : [],
        bestOverviewSharpness: preferCropForSmallDistantTap ? 0 : photoSharpness,
        photos: firstPreview,
        startedAtMs: now,
        lastUpdatedAtMs: now,
      };
      activeFocusRef.current = focusSession;
      setCapturedPhotos(firstPreview);
      burstBufferRef.current.clear();

      const syncedCandidate: ScoutCandidate = {
        ...focusSession.candidate,
        matchedExistingTreasureId: jobId ?? matchedSavedId ?? candidate.matchedExistingTreasureId,
      };
      startLiveTrackingForCandidates(
        [syncedCandidate],
        refGray64,
        photoCapturedAtMs,
        false,
        candidate.needsCloserLook && candidate.detailBox2d
          ? { box: candidate.detailBox2d }
          : null
      );

      guidanceLockedUntilRef.current = now + MIN_GUIDANCE_DWELL_MS;
      pendingGuideResetRef.current = false;
      setStage('tagged-live');
      setGuidanceHeading(heading);
      setGuidanceText(text);
    },
    [releaseActiveFocus, resolveSavedTreasureForId, startLiveTrackingForCandidates]
  );

  const appendFollowUpPhotoToActiveFocus = useCallback(
    (params: {
      focus: ActiveFocusSession;
      fullFrameUrl: string;
      scoutFrameUrl: string;
      frameSharpness: number;
      frameCapturedAtMs: number;
      frameHash: string;
      refGray64: Uint8Array;
      isDetail: boolean;
      feedback?: string;
      trackedItems: ScoutCandidate[];
    }): boolean => {
      const { focus } = params;
      if (!params.fullFrameUrl || focus.photos.length >= MAX_FOCUS_CLUSTER_PHOTOS) {
        return false;
      }
      if (
        params.frameHash &&
        focus.capturedHashes.some((prev) => sceneHashDistance(prev, params.frameHash) < 4)
      ) {
        return false;
      }
      if (
        !params.isDetail &&
        focus.bestOverviewSharpness > 0 &&
        params.frameSharpness <= focus.bestOverviewSharpness + 3
      ) {
        return false;
      }

      const now = Date.now();
      const followUpPhoto = {
        dataUrl: params.fullFrameUrl,
        sharpness: params.frameSharpness,
        isDetail: params.isDetail,
      };

      if (focus.jobId && queueRef.current.hasJob(focus.jobId)) {
        queueRef.current.attachCloseUpPhoto(focus.jobId, followUpPhoto);
      } else {
        const targetId =
          focus.matchedSavedId ?? queueRef.current.getSavedTreasureId(focus.jobId);
        focus.jobId = queueRef.current.enqueue({
          user: userRef.current,
          house: houseRef.current,
          workingTitle: focus.candidate.label,
          visualSummary: focus.candidate.visualSummary || focus.candidate.label,
          preliminarySummary:
            focus.candidate.preliminarySummary ||
            focus.candidate.visualSummary ||
            focus.candidate.label,
          matchedExistingTreasureId: targetId,
          initialPhoto: followUpPhoto,
        });
      }

      if (params.frameHash) {
        focus.capturedHashes.push(params.frameHash);
      }
      if (!params.isDetail) {
        focus.bestOverviewSharpness = Math.max(focus.bestOverviewSharpness, params.frameSharpness);
        if (params.scoutFrameUrl) {
          focus.referenceScoutFrameUrl = params.scoutFrameUrl;
        }
      }
      focus.lastUpdatedAtMs = now;

      const nextNum = focus.photos.length + 1;
      const nextPreview: CapturedPreviewPhoto = {
        id: `shot_${now}_${nextNum}`,
        dataUrl: params.fullFrameUrl,
        label: params.isDetail
          ? `Detail picture ${nextNum} of ${focus.candidate.label}`
          : `Clearer picture ${nextNum} of ${focus.candidate.label}`,
        isDetail: params.isDetail,
      };
      focus.photos = [...focus.photos, nextPreview];
      setCapturedPhotos(focus.photos);

      const primaryBoxCandidate: ScoutCandidate = params.trackedItems[0]
        ? {
            ...params.trackedItems[0],
            label: focus.candidate.label,
            matchedExistingTreasureId: focus.jobId ?? focus.matchedSavedId,
          }
        : {
            ...focus.candidate,
            box2d: [140, 140, 860, 860],
            matchedExistingTreasureId: focus.jobId ?? focus.matchedSavedId,
          };

      startLiveTrackingForCandidates(
        [primaryBoxCandidate],
        params.refGray64,
        params.frameCapturedAtMs,
        false
      );

      guidanceLockedUntilRef.current = now + MIN_GUIDANCE_DWELL_MS;
      setStage('tagged-live');
      setGuidanceHeading(
        params.isDetail
          ? `Picture ${nextNum} Added: ${focus.candidate.label}`
          : `Clearer Picture Added: ${focus.candidate.label}`
      );
      setGuidanceText(
        params.feedback ||
          (params.isDetail
            ? 'Got that closer detail picture. Show another angle if you like, or point at your next find.'
            : 'Got a clearer full view. Flip to check for maker marks, or point at your next find.')
      );
      return true;
    },
    [startLiveTrackingForCandidates]
  );

  const runScoutPass = useCallback(
    async (params: {
      scoutFrameUrl: string;
      fullFrameUrl: string;
      frameSharpness: number;
      frameCapturedAtMs: number;
      frameHash: string;
      smallGray: Uint8Array;
      refGray64: Uint8Array;
      cropSnapshot: HTMLCanvasElement | null;
    }) => {
      const myToken = ++flowTokenRef.current;
      scoutInFlightRef.current = true;
      setErrorBanner(null);

      const nowAtStart = Date.now();
      const currentFocus = activeFocusRef.current;
      const isFocusStillFresh =
        Boolean(currentFocus) &&
        nowAtStart - currentFocus!.lastUpdatedAtMs <= ACTIVE_FOCUS_TTL_MS;
      if (currentFocus && !isFocusStillFresh) {
        releaseActiveFocus();
      }

      const activeFocusContext: ActiveFocusContext | null =
        isFocusStillFresh && currentFocus?.referenceScoutFrameUrl
          ? {
              id: currentFocus.jobId ?? currentFocus.matchedSavedId ?? currentFocus.candidate.id,
              label: currentFocus.candidate.label,
              visualSummary:
                currentFocus.candidate.visualSummary || currentFocus.candidate.label,
              referenceFrameDataUrl: currentFocus.referenceScoutFrameUrl,
              lastHint: currentFocus.candidate.closerHint,
              photoCount: currentFocus.photos.length,
            }
          : null;

      try {
        const result = await scoutRoomWithGemini(
          params.scoutFrameUrl,
          treasuresRef.current,
          queueRef.current.getInFlightCatalog(),
          activeFocusContext
        );
        if (flowTokenRef.current !== myToken) {
          clearScoutSceneMemory();
          return;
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

        const liveFocus = activeFocusRef.current;
        const relation = result.activeFocusRelation ?? 'none';

        // 1. Multimodal Mind-Reader: user flipped the focused item over or moved closer for a clue/hero shot!
        if (
          liveFocus &&
          (relation === 'same_item_new_clue' || relation === 'same_item_better_overview')
        ) {
          const added = appendFollowUpPhotoToActiveFocus({
            focus: liveFocus,
            fullFrameUrl: params.fullFrameUrl,
            scoutFrameUrl: params.scoutFrameUrl,
            frameSharpness: params.frameSharpness,
            frameCapturedAtMs: params.frameCapturedAtMs,
            frameHash: params.frameHash,
            refGray64: params.refGray64,
            isDetail: relation === 'same_item_new_clue',
            feedback: result.focusFeedback,
            trackedItems: withCrops,
          });
          if (added) {
            consecutiveEmptyScoutsRef.current = 0;
            return;
          }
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
          // Keep activeFocusRef intact on empty frames (e.g., setting phone on table to use two hands to flip a heavy bowl!).
          clearLiveBoxesOnly();
          if (!activeFocusRef.current) {
            setStage('scouting');
            if (Date.now() >= guidanceLockedUntilRef.current) {
              setGuidanceHeading(INITIAL_GUIDE_HEADING);
              setGuidanceText(
                'Slowly point your camera around the room. Keep it steady for a moment.'
              );
            }
          }
          return;
        }
        consecutiveEmptyScoutsRef.current = 0;

        const decision = classifyCandidateSelection(withCrops);

        // 2. Still pointing at the same angle of the active item (e.g., setting it back down) with no new unfound dominant target.
        if (liveFocus && relation === 'same_item_unchanged' && decision.mode !== 'auto-lock') {
          startLiveTrackingForCandidates(
            decision.candidates,
            params.refGray64,
            params.frameCapturedAtMs,
            false
          );
          setStage('tagged-live');
          return;
        }

        // 3. Hands-free Focusing on a dominant unfound item!
        if (decision.mode === 'auto-lock' && decision.primary) {
          focusOnCandidate(decision.primary, {
            dataUrl: params.fullFrameUrl,
            scoutFrameUrl: params.scoutFrameUrl,
            sharpness: params.frameSharpness,
            capturedAtMs: params.frameCapturedAtMs,
            smallGray: params.smallGray,
            gray64: params.refGray64,
          });
          return;
        }

        // 4. Exploring ("Free Guy Glasses") — multiple potential finds, known items with Coolness Points, or a distant item ahead.
        if (
          liveFocus &&
          (relation === 'pulled_back_exploring' ||
            relation === 'switched_to_new_item' ||
            Date.now() - liveFocus.lastUpdatedAtMs >= 2_400)
        ) {
          releaseActiveFocus();
        }

        // Quietly sharpen an already-saved item's cover photo if the user leaned closely into it alone.
        if (
          !activeFocusRef.current &&
          decision.candidates.length === 1 &&
          decision.candidates[0].matchedExistingTreasureId &&
          getBoxAreaRatio(decision.candidates[0].box2d) >= 0.30
        ) {
          const saved = resolveSavedTreasureForId(
            decision.candidates[0].matchedExistingTreasureId
          );
          if (saved && params.frameSharpness > saved.heroPhotoSharpness + 6) {
            queueRef.current.enqueue({
              user: userRef.current,
              house: houseRef.current,
              workingTitle: saved.title,
              visualSummary: decision.candidates[0].visualSummary || saved.visualSummary,
              preliminarySummary:
                decision.candidates[0].preliminarySummary || saved.visualSummary,
              matchedExistingTreasureId: saved.id,
              initialPhoto: {
                dataUrl: params.fullFrameUrl,
                sharpness: params.frameSharpness,
                isDetail: false,
              },
              photoOnly: true,
            });
          }
        }

        const showArrow = decision.mode === 'guide-closer';
        startLiveTrackingForCandidates(
          decision.candidates,
          params.refGray64,
          params.frameCapturedAtMs,
          showArrow
        );

        guideCloserStartedAtRef.current = Date.now();
        pendingGuideResetRef.current = false;
        setStage('guide-closer');

        if (!activeFocusRef.current) {
          const unfoundCount = decision.candidates.filter(
            (c) => !c.matchedExistingTreasureId
          ).length;
          setGuidanceHeading(
            decision.mode === 'guide-closer'
              ? 'Interesting Item Ahead'
              : unfoundCount > 0
                ? 'Exploring Around You'
                : 'Looking Around the Room'
          );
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
        }
      }
    },
    [
      appendFollowUpPhotoToActiveFocus,
      clearLiveBoxesOnly,
      clearScoutSceneMemory,
      focusOnCandidate,
      recoverToScoutingOnError,
      releaseActiveFocus,
      resolveSavedTreasureForId,
      startLiveTrackingForCandidates,
    ]
  );

  // Real-time 140ms on-device 2D box tracker loop: keeps floating world tags glued onto objects.
  useEffect(() => {
    if (!isActive || (stage !== 'guide-closer' && stage !== 'tagged-live')) {
      return;
    }

    const handleLiveBoxesLost = () => {
      // Clear only 2D boxes; keep activeFocusRef so hand movement while flipping an object never loses focus!
      clearLiveBoxesOnly();
      clearScoutSceneMemory();
      if (!activeFocusRef.current) {
        pendingGuideResetRef.current = true;
        setStage('scouting');
        if (Date.now() >= guidanceLockedUntilRef.current) {
          setGuidanceHeading(INITIAL_GUIDE_HEADING);
          setGuidanceText(INITIAL_GUIDE_TEXT);
          pendingGuideResetRef.current = false;
        }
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
        handleLiveBoxesLost();
        return;
      }
      if (!multiTrackerRef.current.isActive) return;

      const trackResult = multiTrackerRef.current.updateAll(gray64);
      if (trackResult.lostAll || trackResult.boxes.length === 0) {
        handleLiveBoxesLost();
        return;
      }

      const candidateMap = trackedCandidatesByIdRef.current;
      const nextOverlays: OverlayBox[] = [];
      const nextTags: FloatingWorldTag[] = [];

      for (const entry of trackResult.boxes) {
        if (entry.id === '__detail_spot__') {
          if (activeFocusRef.current && activeFocusRef.current.photos.length <= 1) {
            nextOverlays.push({
              box: entry.box,
              label: 'Closer Detail Spot',
              color: '#1B4D89',
              variant: 'detail',
              hideLabelPill: false,
            });
          }
          continue;
        }
        const cand = candidateMap.get(entry.id);
        if (!cand) continue;
        const { tag, overlay } = describeCandidateWorldTag(
          cand,
          entry.box,
          activeFocusRef.current
        );
        nextOverlays.push(overlay);
        nextTags.push(tag);
      }

      liveOverlayBoxesRef.current = nextOverlays;
      paintOverlay(nextOverlays, showPrimaryArrowRef.current);

      const prevTags = floatingTagsRef.current;
      const shouldUpdateTags =
        prevTags.length !== nextTags.length ||
        nextTags.some((t, i) => {
          const prev = prevTags[i];
          return (
            !prev ||
            prev.id !== t.id ||
            prev.status !== t.status ||
            boxesDifferBeyondEpsilon(prev.box2d, t.box2d)
          );
        });
      if (shouldUpdateTags) {
        setFloatingTags(nextTags);
      }

      // Fast hands-free lock-on when physically walking up to a distant unfound item and pausing steadily.
      if (stageRef.current === 'guide-closer' && !activeFocusRef.current && trackerDelta < 9) {
        const unfoundTracked = trackResult.boxes
          .filter((b) => {
            const c = candidateMap.get(b.id);
            return Boolean(c && !c.matchedExistingTreasureId);
          })
          .sort((a, b) => getBoxAreaRatio(b.box) - getBoxAreaRatio(a.box));

        const primaryTracked = unfoundTracked[0];
        const secondArea = unfoundTracked[1] ? getBoxAreaRatio(unfoundTracked[1].box) : 0;
        const primaryArea = primaryTracked ? getBoxAreaRatio(primaryTracked.box) : 0;
        const dominates = unfoundTracked.length === 1 || primaryArea > secondArea * 1.85;

        if (
          primaryTracked &&
          dominates &&
          primaryTracked.confidence >= 0.6 &&
          primaryArea >= 0.30 &&
          Date.now() - guideCloserStartedAtRef.current >= MIN_GUIDE_BOX_LOCK_MS
        ) {
          const cand = candidateMap.get(primaryTracked.id);
          if (cand) {
            focusOnCandidate({
              ...cand,
              box2d: primaryTracked.box,
            });
          }
        }
      }
    }, 140);

    return () => window.clearInterval(trackerTimer);
  }, [
    clearLiveBoxesOnly,
    clearScoutSceneMemory,
    describeCandidateWorldTag,
    focusOnCandidate,
    isActive,
    paintOverlay,
    stage,
  ]);

  // Persistent Stage 0 sampling loop (360ms): runs seamlessly across both Exploring and Focusing!
  useEffect(() => {
    if (!isActive) {
      return;
    }

    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      const currentStage = stageRef.current;
      if (currentStage === 'outside-house-blocked' || currentStage === 'crop-picker') {
        return;
      }

      const tickNow = Date.now();
      const gray64 = frameCaptureRef.current.sampleGray64FromVideo();
      if (!gray64) {
        return;
      }
      breadcrumbsRef.current.push(tickNow, gray64);

      const delta = lastGrayRef.current ? computeFrameDelta(lastGrayRef.current, gray64) : 12;
      lastGrayRef.current = gray64;

      const accelDelta = latestAccelDeltaRef.current;
      latestAccelDeltaRef.current = 0;

      const restStatus = restDetectorRef.current.update(delta, tickNow, accelDelta);
      if (restStatus.justPaused) {
        clearAllTrackingAndFocus();
        setStage('idle-resting');
        setGuidanceHeading('Paused While Phone Is Resting');
        setGuidanceText(
          'Your phone stayed still for over a minute, so scanning paused to save usage. Pick up the phone to keep looking.'
        );
        return;
      }
      if (restStatus.justWoke) {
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
        !activeFocusRef.current &&
        now >= guidanceLockedUntilRef.current
      ) {
        pendingGuideResetRef.current = false;
        setGuidanceHeading(INITIAL_GUIDE_HEADING);
        setGuidanceText(INITIAL_GUIDE_TEXT);
      }

      if (delta < 21) {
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

      const hasFocus = Boolean(activeFocusRef.current);
      if (
        !scoutInFlightRef.current &&
        burstBufferRef.current.size >= 2 &&
        now - lastScoutAtRef.current > SCOUT_COOLDOWN_MS &&
        (stageRef.current !== 'guide-closer' || now - guideCloserStartedAtRef.current >= 1_400) &&
        (!hasFocus || now - (activeFocusRef.current?.lastUpdatedAtMs ?? 0) >= 1_100)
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

        // Slightly more sensitive scene-change check when Focusing so leaning closer or flipping triggers briskly.
        const simThreshold = hasFocus ? 0.93 : stageRef.current === 'guide-closer' ? 0.92 : 0.90;
        const hashThreshold = hasFocus ? 5 : stageRef.current === 'guide-closer' ? 5 : 6;

        let isNewScene: boolean;
        if (embedding && lastScoutEmbeddingRef.current) {
          const sim =
            embedderRef.current?.cosineSimilarity(embedding, lastScoutEmbeddingRef.current) ?? 0;
          isNewScene = sim < simThreshold;
        } else {
          isNewScene = sceneHashDistance(hash, lastScoutHashRef.current) >= hashThreshold;
        }

        const shouldRetryEmptyScout =
          !hasFocus &&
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
            frameHash: hash,
            smallGray: best.smallGray,
            refGray64: refGray,
            cropSnapshot,
          });
        }
      }
    }, SAMPLE_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [clearAllTrackingAndFocus, clearScoutSceneMemory, isActive, runScoutPass]);

  const handleSelectFloatingTag = useCallback(
    (tag: FloatingWorldTag) => {
      if (!tag.candidate) return;
      focusOnCandidate({
        ...tag.candidate,
        box2d: tag.box2d,
      });
    },
    [focusOnCandidate]
  );

  const handleSelectCropCandidate = useCallback(
    (candidate: ScoutCandidate) => {
      focusOnCandidate(
        candidate,
        candidate.cropDataUrl
          ? {
              dataUrl: candidate.cropDataUrl,
              scoutFrameUrl: candidate.cropDataUrl,
              sharpness: candidate.cropSharpness ?? 0,
            }
          : undefined
      );
    },
    [focusOnCandidate]
  );

  const handleSkipCropPicker = useCallback(() => {
    flowTokenRef.current += 1;
    setScoutCandidates([]);
    clearScoutSceneMemory();
    guidanceLockedUntilRef.current = 0;
    clearAllTrackingAndFocus();
    setStage('scouting');
    setGuidanceHeading(INITIAL_GUIDE_HEADING);
    setGuidanceText('Point your camera at another spot in the room.');
  }, [clearAllTrackingAndFocus, clearScoutSceneMemory]);

  const repaintCurrentOverlays = useCallback(() => {
    if (liveOverlayBoxesRef.current.length > 0) {
      paintOverlay(liveOverlayBoxesRef.current, showPrimaryArrowRef.current);
    }
  }, [paintOverlay]);

  return {
    stage,
    guidanceHeading,
    guidanceText,
    capturedPhotos,
    floatingTags,
    scoutCandidates,
    errorBanner,
    handlePageHiddenReset,
    wakeAndResetScanStateAfterSleep,
    handleProximityBlocked,
    handleProximityAllowed,
    handleProximityError,
    handleSelectFloatingTag,
    handleSelectCropCandidate,
    handleSkipCropPicker,
    repaintCurrentOverlays,
  };
}
