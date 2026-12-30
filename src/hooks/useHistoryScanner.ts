import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type {
  ActiveFocusContext,
  BoundingBox2D,
  CapturedPreviewPhoto,
  CompletedFindSummary,
  FloatingWorldTag,
  HouseMembership,
  ScanStage,
  ScoutCandidate,
  HistoryItem,
  UserProfile,
} from '../types/history';
import {
  MIN_VISUAL_DETAIL_SCORE,
  RestingPhoneDetector,
  RollingSharpFrameBuffer,
  classifyCandidateSelection,
  computeBoxIoU,
  computeFrameDelta,
  computeScenePerceptualHash,
  computeVisualDetailScore,
  cropNormalizedBoxWithSharpness,
  didCameraPanFromAnchor,
  extractSmallGrayscale,
  getBoxAreaRatio,
  inspectCameraPanFromAnchor,
  materializeFrameDataUrl,
  sceneHashDistance,
} from '../vision/frameAnalyzer';
import { paintOverlayToCanvas, type OverlayBox } from '../vision/overlayRenderer';
import { scoutRoomWithGemini } from '../services/aiCascade';
import type { BackgroundResearchQueue } from '../services/backgroundResearch';
import { getActiveModelNames } from '../services/firebase';
import { logClientError, logClientWarn } from '../services/clientLogger';
import { toActionableError, type ActionableError } from '../services/plainErrors';
import { TRACKER_GRID_SIZE, useFrameCapture } from './useFrameCapture';

const MIN_GUIDANCE_DWELL_MS = 7_500;
const SCOUT_COOLDOWN_MS = 1_350;
const EMPTY_SCOUT_RETRY_MS = 6_000;
const SAMPLE_INTERVAL_MS = 360;
const PAN_WATCH_INTERVAL_MS = 180;
const WHIP_PAN_STEP_DELTA = 26;
const OVERLAY_FADE_MS = 230;
const MIN_SCOUT_SHARPNESS = 25;
const MAX_SETTLED_FRAME_DELTA = 12;
const ACTIVE_FOCUS_TTL_MS = 45_000;
const MAX_FOCUS_CLUSTER_PHOTOS = 6;

function resolveObjectSharpness(
  candidate: ScoutCandidate | undefined,
  frameSharpness: number
): number {
  if (candidate?.cropSharpness !== undefined && Number.isFinite(candidate.cropSharpness)) {
    return candidate.cropSharpness;
  }
  return frameSharpness;
}

const INITIAL_GUIDE_HEADING = 'Looking Around the Room';
const INITIAL_GUIDE_TEXT =
  'Point your camera steadily at a shelf, wall, drawer, or piece of furniture to spot hidden history around you.';

interface ActiveFocusSession {
  jobId: string | null;
  matchedSavedId: string | null;
  candidate: ScoutCandidate;
  referenceScoutFrameUrl: string;
  capturedHashes: string[];
  bestOverviewSharpness: number;
  photos: CapturedPreviewPhoto[];
  lastUpdatedAtMs: number;
}

interface PinnedBoxTraceMeta {
  pinnedAtMs: number;
  boxes: number;
  greenBoxes: number;
  completedBoxes: number;
}

interface UseHistoryScannerOptions {
  user: UserProfile;
  house: HouseMembership;
  items: HistoryItem[];
  researchQueue: BackgroundResearchQueue;
  latestCompletedFind: CompletedFindSummary | null;
  isActive: boolean;
  videoRef: RefObject<HTMLVideoElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  onClearBackgroundError: () => void;
}

/**
 * Owns the seamless Exploring <-> Focusing "magic glasses" loop:
 * - Holds Gemini-spotted tags completely steady while the camera is still (ignoring people moving in front of the lens),
 *   fades them out smoothly when the camera pans, and re-pins fresh tags as soon as the camera settles.
 * - Active Focus survives hand/camera shake without amnesia so reaching out to lift and flip an item over
 *   links the underside or closer view automatically via multimodal Gemini comparison.
 * - Pulling back wide or aiming at a new item glides straight back to Exploring with zero trap modes.
 */
export function useHistoryScanner({
  user,
  house,
  items,
  researchQueue,
  latestCompletedFind,
  isActive,
  videoRef,
  canvasRef,
  onClearBackgroundError,
}: UseHistoryScannerOptions) {
  const frameCapture = useFrameCapture(videoRef);
  const frameCaptureRef = useRef(frameCapture);
  frameCaptureRef.current = frameCapture;

  const userRef = useRef(user);
  userRef.current = user;
  const houseRef = useRef(house);
  houseRef.current = house;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const queueRef = useRef(researchQueue);
  queueRef.current = researchQueue;
  const latestCompletedFindRef = useRef(latestCompletedFind);
  latestCompletedFindRef.current = latestCompletedFind;
  const onClearBgErrorRef = useRef(onClearBackgroundError);
  onClearBgErrorRef.current = onClearBackgroundError;

  const burstBufferRef = useRef(new RollingSharpFrameBuffer(6));
  const restDetectorRef = useRef(new RestingPhoneDetector(90_000, 2.6));

  const lastGrayRef = useRef<Uint8Array | null>(null);
  const pinnedAnchorGrayRef = useRef<Uint8Array | null>(null);
  const lastPanWatchGrayRef = useRef<Uint8Array | null>(null);
  const fadeClearTimerRef = useRef<number | null>(null);
  const lastScoutHashRef = useRef<string>('');
  const lastScoutAtRef = useRef<number>(0);
  const scoutInFlightRef = useRef<boolean>(false);
  const consecutiveEmptyScoutsRef = useRef<number>(0);

  const guidanceLockedUntilRef = useRef<number>(0);
  const guideCloserStartedAtRef = useRef<number>(0);
  const pendingGuideResetRef = useRef<boolean>(false);
  const liveOverlayBoxesRef = useRef<OverlayBox[]>([]);
  const showPrimaryArrowRef = useRef<boolean>(false);
  const activeFocusRef = useRef<ActiveFocusSession | null>(null);
  const lastAnnouncedFindIdRef = useRef<string | null>(null);
  const seenSavedIdsRef = useRef<Set<string>>(new Set());
  const deletedSavedIdsRef = useRef<Set<string>>(new Set());
  const boxTraceSeqRef = useRef<number>(0);
  const pinnedTraceMetaRef = useRef<PinnedBoxTraceMeta | null>(null);

  const lastAccelMagRef = useRef<number | null>(null);
  const latestAccelDeltaRef = useRef<number>(0);
  const flowTokenRef = useRef<number>(0);

  const [stage, setStage] = useState<ScanStage>('scouting');
  const stageRef = useRef<ScanStage>('scouting');
  stageRef.current = stage;
  const [guidanceHeading, setGuidanceHeading] = useState(INITIAL_GUIDE_HEADING);
  const [guidanceText, setGuidanceText] = useState(INITIAL_GUIDE_TEXT);
  const [capturedPhotos, setCapturedPhotos] = useState<CapturedPreviewPhoto[]>([]);
  const [floatingTags, setFloatingTags] = useState<FloatingWorldTag[]>([]);
  const floatingTagsRef = useRef<FloatingWorldTag[]>([]);
  floatingTagsRef.current = floatingTags;
  const [overlaysVisible, setOverlaysVisible] = useState<boolean>(false);
  const overlaysVisibleRef = useRef<boolean>(false);
  overlaysVisibleRef.current = overlaysVisible;
  const [errorBanner, setErrorBanner] = useState<ActionableError | null>(null);

  // Emits strictly anonymous numeric/enum box transitions (never item labels, room text, or IDs).
  const logBoxTrace = useCallback(
    (event: string, stats: Record<string, number | boolean | string>) => {
      const seq = ++boxTraceSeqRef.current;
      logClientWarn('box_lifecycle', `#${seq} ${event}`, { event, ...stats });
    },
    []
  );

  const consumePinnedTraceForClear = useCallback(
    (reason: string, extra?: Record<string, number | boolean | string>) => {
      const prev = pinnedTraceMetaRef.current;
      if (!prev) return;
      pinnedTraceMetaRef.current = null;
      logBoxTrace(reason, {
        msVisible: Math.max(0, Date.now() - prev.pinnedAtMs),
        prevBoxes: prev.boxes,
        prevGreen: prev.greenBoxes,
        prevCompleted: prev.completedBoxes,
        hasFocus: Boolean(activeFocusRef.current),
        stage: stageRef.current,
        ...extra,
      });
    },
    [logBoxTrace]
  );

  const cancelPendingFadeClear = useCallback(() => {
    if (fadeClearTimerRef.current !== null) {
      window.clearTimeout(fadeClearTimerRef.current);
      fadeClearTimerRef.current = null;
    }
  }, []);

  const paintOverlay = useCallback(
    (boxes: OverlayBox[], showArrow: boolean) => {
      showPrimaryArrowRef.current = showArrow;
      paintOverlayToCanvas(canvasRef.current, boxes, showArrow);
    },
    [canvasRef]
  );

  const clearScoutSceneMemory = useCallback(() => {
    lastScoutHashRef.current = '';
    lastScoutAtRef.current = 0;
  }, []);

  /**
   * Immediately clears 2D boxes on the viewfinder while preserving `activeFocusRef`
   * so hand shake while picking up and flipping an object never causes camera-shake amnesia.
   */
  const clearLiveBoxesOnly = useCallback(
    (reason: string = 'cleared_immediate') => {
      consumePinnedTraceForClear(reason);
      cancelPendingFadeClear();
      pinnedAnchorGrayRef.current = null;
      lastPanWatchGrayRef.current = null;
      liveOverlayBoxesRef.current = [];
      setOverlaysVisible(false);
      setFloatingTags([]);
      paintOverlay([], false);
    },
    [cancelPendingFadeClear, consumePinnedTraceForClear, paintOverlay]
  );

  /**
   * Smoothly fades out currently pinned tags and outlines via CSS opacity when the camera pans,
   * then clears stale DOM/canvas nodes after the fade completes.
   */
  const fadeOutLiveBoxesOnly = useCallback(
    (
      reason: string = 'faded_unspecified',
      extra?: Record<string, number | boolean | string>
    ) => {
      consumePinnedTraceForClear(reason, extra);
      pinnedAnchorGrayRef.current = null;
      lastPanWatchGrayRef.current = null;
      setOverlaysVisible(false);
      cancelPendingFadeClear();
      fadeClearTimerRef.current = window.setTimeout(() => {
        fadeClearTimerRef.current = null;
        liveOverlayBoxesRef.current = [];
        setFloatingTags([]);
        paintOverlay([], false);
      }, OVERLAY_FADE_MS);
    },
    [cancelPendingFadeClear, consumePinnedTraceForClear, paintOverlay]
  );

  const releaseActiveFocus = useCallback(() => {
    activeFocusRef.current = null;
    setCapturedPhotos([]);
  }, []);

  const clearAllTrackingAndFocus = useCallback(
    (reason: string = 'cleared_reset') => {
      releaseActiveFocus();
      clearLiveBoxesOnly(reason);
    },
    [clearLiveBoxesOnly, releaseActiveFocus]
  );

  const resolveSavedItemForId = useCallback(
    (id: string | null | undefined): HistoryItem | null => {
      if (!id) return null;
      const direct = itemsRef.current.find((t) => t.id === id);
      if (direct) return direct;
      const mappedId = queueRef.current.getSavedItemId(id);
      if (!mappedId) return null;
      return itemsRef.current.find((t) => t.id === mappedId) ?? null;
    },
    []
  );

  const describeCandidateWorldTag = useCallback(
    (
      candidate: ScoutCandidate,
      box: BoundingBox2D,
      focus: ActiveFocusSession | null
    ): { tag: FloatingWorldTag; overlay: OverlayBox } => {
      const matchedId = candidate.matchedExistingItemId ?? null;
      const matchesActiveFocus =
        Boolean(focus) &&
        (candidate.id === focus!.candidate.id ||
          (Boolean(matchedId) &&
            (matchedId === focus!.jobId || matchedId === focus!.matchedSavedId)));

      const lookupId =
        matchedId ?? (matchesActiveFocus ? focus?.jobId ?? focus?.matchedSavedId ?? null : null);
      const isFocusStillRunning =
        matchesActiveFocus &&
        Boolean(focus?.jobId && queueRef.current.isActivelyRunningJobId(focus.jobId));

      if (!isFocusStillRunning) {
        const saved = resolveSavedItemForId(lookupId);
        if (saved) {
          const rankedTitle = saved.houseRank ? `#${saved.houseRank} ${saved.title}` : saved.title;
          return {
            tag: {
              id: candidate.id,
              label: rankedTitle,
              sublabel: saved.eraGuess || 'In History List',
              box2d: box,
              status: 'completed',
              houseRank: saved.houseRank,
              candidate,
            },
            overlay: {
              box,
              label: rankedTitle,
              color: '#1E5638',
              variant: 'tagged',
              hideLabelPill: true,
            },
          };
        }

        const recentDone = latestCompletedFindRef.current;
        const mappedSavedId = queueRef.current.getSavedItemId(lookupId);
        if (
          recentDone &&
          !deletedSavedIdsRef.current.has(recentDone.id) &&
          lookupId &&
          (lookupId === recentDone.id || mappedSavedId === recentDone.id)
        ) {
          return {
            tag: {
              id: candidate.id,
              label: recentDone.title,
              sublabel: 'In History List',
              box2d: box,
              status: 'completed',
              candidate,
            },
            overlay: {
              box,
              label: recentDone.title,
              color: '#1E5638',
              variant: 'tagged',
              hideLabelPill: true,
            },
          };
        }
      }

      if (matchesActiveFocus && focus) {
        const sublabel =
          focus.photos.length > 1
            ? `${focus.photos.length} pictures · Keep exploring`
            : 'Got picture · Keep exploring';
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

      if (matchedId && queueRef.current.isInFlightJobId(matchedId)) {
        return {
          tag: {
            id: candidate.id,
            label: candidate.label,
            sublabel: 'Saving story · Keep exploring',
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
    [resolveSavedItemForId]
  );

  // Live-bloom any visible floating tags when background research finishes saving an item,
  // and cleanly downgrade tags if a saved item was deleted from the house list.
  useEffect(() => {
    const currentSavedIds = new Set(items.map((t) => t.id));
    for (const id of currentSavedIds) {
      deletedSavedIdsRef.current.delete(id);
    }

    const deletedAliases = new Set<string>();
    for (const prevId of seenSavedIdsRef.current) {
      if (!currentSavedIds.has(prevId)) {
        deletedSavedIdsRef.current.add(prevId);
        deletedAliases.add(prevId);

        const focus = activeFocusRef.current;
        const focusJobId = focus?.jobId ?? null;
        const focusSavedId =
          focus?.matchedSavedId ??
          (focusJobId ? queueRef.current.getSavedItemId(focusJobId) : null);
        if (focus && (focus.matchedSavedId === prevId || focusSavedId === prevId)) {
          if (focusJobId) {
            deletedAliases.add(focusJobId);
          }
          releaseActiveFocus();
        }

        for (const tag of floatingTagsRef.current) {
          const cid = tag.candidate?.matchedExistingItemId;
          if (cid && queueRef.current.getSavedItemId(cid) === prevId) {
            deletedAliases.add(cid);
          }
        }

        queueRef.current.forgetItem(prevId);
      }
    }
    seenSavedIdsRef.current = currentSavedIds;

    if (floatingTagsRef.current.length === 0) return;
    let changed = false;
    const nextTags = floatingTagsRef.current.map((tag) => {
      if (!tag.candidate) return tag;
      const candMatchedId = tag.candidate.matchedExistingItemId;
      const mappedCandId = candMatchedId
        ? queueRef.current.getSavedItemId(candMatchedId)
        : null;
      const wasDeleted = Boolean(
        candMatchedId &&
          (deletedSavedIdsRef.current.has(candMatchedId) ||
            deletedAliases.has(candMatchedId) ||
            (mappedCandId && deletedSavedIdsRef.current.has(mappedCandId)))
      );
      const effectiveCandidate = wasDeleted
        ? { ...tag.candidate, matchedExistingItemId: undefined }
        : tag.candidate;
      const { tag: refreshed } = describeCandidateWorldTag(
        effectiveCandidate,
        tag.box2d,
        activeFocusRef.current
      );
      if (
        wasDeleted ||
        refreshed.status !== tag.status ||
        refreshed.sublabel !== tag.sublabel ||
        refreshed.label !== tag.label ||
        refreshed.historyScore !== tag.historyScore ||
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
  }, [describeCandidateWorldTag, latestCompletedFind, releaseActiveFocus, items]);

  const handlePageHiddenReset = useCallback(() => {
    burstBufferRef.current.clear();
    lastGrayRef.current = null;
    if (
      stageRef.current === 'scouting' ||
      stageRef.current === 'guide-closer' ||
      stageRef.current === 'tagged-live'
    ) {
      clearAllTrackingAndFocus('cleared_page_hidden');
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
    }
  }, [clearAllTrackingAndFocus]);

  const wakeAndResetScanStateAfterSleep = useCallback(() => {
    restDetectorRef.current.reset(Date.now());
    lastGrayRef.current = null;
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
      clearAllTrackingAndFocus('cleared_wake_reset');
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
    (
      heading: string,
      err: unknown,
      fallback: { whatHappened: string; howToFix: string },
      resetStage: boolean = true
    ) => {
      const actionable = toActionableError(err, fallback);
      setErrorBanner(actionable);
      setGuidanceHeading(heading);
      setGuidanceText(actionable.howToFix);
      guidanceLockedUntilRef.current = Date.now() + MIN_GUIDANCE_DWELL_MS;
      lastScoutHashRef.current = '';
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
      clearAllTrackingAndFocus('cleared_outside_house');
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

  const handleProximityError = useCallback(
    (heading: string, text: string, banner: ActionableError) => {
      setGuidanceHeading(heading);
      setGuidanceText(text);
      setErrorBanner(banner);
    },
    []
  );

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

  // Announce newly finished background finds immediately — including when the user stayed pointing at that item!
  useEffect(() => {
    if (!latestCompletedFind) return;
    if (lastAnnouncedFindIdRef.current === latestCompletedFind.id) return;

    const focus = activeFocusRef.current;
    const matchesCurrentFocus = Boolean(
      focus &&
        (focus.matchedSavedId === latestCompletedFind.id ||
          queueRef.current.getSavedItemId(focus.jobId) === latestCompletedFind.id)
    );
    const otherFocusStillRunning = Boolean(
      focus &&
        !matchesCurrentFocus &&
        focus.jobId &&
        queueRef.current.isActivelyRunningJobId(focus.jobId)
    );

    if (otherFocusStillRunning) {
      return;
    }
    if (!matchesCurrentFocus && Date.now() < guidanceLockedUntilRef.current) {
      return;
    }

    lastAnnouncedFindIdRef.current = latestCompletedFind.id;
    if (matchesCurrentFocus && focus) {
      focus.matchedSavedId = latestCompletedFind.id;
    }
    setGuidanceHeading(`Added to List: ${latestCompletedFind.title}`);
    setGuidanceText(
      'Saved. Open History List anytime to read its story, or keep looking around.'
    );
    guidanceLockedUntilRef.current = Date.now() + MIN_GUIDANCE_DWELL_MS;
  }, [latestCompletedFind]);

  // Clear overlays and reset scene memory when view becomes inactive (e.g., reading History List)
  // so returning to the camera re-boxes the current room view immediately instead of going blank.
  useEffect(() => {
    if (!isActive) {
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
      clearScoutSceneMemory();
      clearAllTrackingAndFocus('cleared_view_inactive');
      burstBufferRef.current.clear();
      if (stageRef.current !== 'outside-house-blocked') {
        setStage('scouting');
      }
    }
  }, [clearAllTrackingAndFocus, clearScoutSceneMemory, isActive]);

  useEffect(() => {
    return () => {
      cancelPendingFadeClear();
    };
  }, [cancelPendingFadeClear]);

  /**
   * Pins Gemini-spotted tags and outline boxes onto the steady scene without per-frame tracking.
   * - If `verifyAgainstLiveCamera` is true and the camera already panned away while Gemini was thinking,
   *   fades out stale boxes and clears scene memory so the new steady view scouts immediately.
   * - If the camera did NOT pan since the previous pinned anchor, preserves matching items' pinned
   *   coordinates and IDs so LLM bounding-box rounding jitter never makes stationary tags twitch.
   */
  const pinSteadyCandidates = useCallback(
    (
      candidates: ScoutCandidate[],
      refGray64: Uint8Array | null,
      showArrowToPrimary: boolean,
      detailSpot?: { box: BoundingBox2D } | null,
      verifyAgainstLiveCamera: boolean = false
    ): boolean => {
      if (candidates.length === 0) {
        clearLiveBoxesOnly('cleared_empty_candidates');
        return false;
      }

      const liveGray = frameCaptureRef.current.sampleGray64FromVideo();
      if (verifyAgainstLiveCamera && refGray64 && liveGray) {
        const pan = inspectCameraPanFromAnchor(refGray64, liveGray, TRACKER_GRID_SIZE);
        if (pan.panned) {
          const hadVisible = Boolean(pinnedTraceMetaRef.current);
          fadeOutLiveBoxesOnly('pin_aborted_live_pan', {
            incomingBoxes: candidates.length,
            corners: pan.cornerCount,
            stillCorners: pan.stationaryCornerCount,
            changedTiles: pan.changedTilesCount,
          });
          if (!hadVisible) {
            logBoxTrace('pin_aborted_live_pan', {
              msVisible: 0,
              prevBoxes: 0,
              prevGreen: 0,
              incomingBoxes: candidates.length,
              hasFocus: Boolean(activeFocusRef.current),
              stage: stageRef.current,
              corners: pan.cornerCount,
              stillCorners: pan.stationaryCornerCount,
              changedTiles: pan.changedTilesCount,
            });
          }
          clearScoutSceneMemory();
          return false;
        }
      }

      const prevAnchor = pinnedAnchorGrayRef.current;
      const prevTags = overlaysVisibleRef.current ? floatingTagsRef.current : [];
      const sameStationaryView = Boolean(
        prevAnchor &&
          refGray64 &&
          prevTags.length > 0 &&
          !didCameraPanFromAnchor(prevAnchor, refGray64, TRACKER_GRID_SIZE)
      );
      const usedPrevIds = new Set<string>();

      const overlays: OverlayBox[] = [];
      const nextTags: FloatingWorldTag[] = [];

      for (const rawCand of candidates) {
        let stabilizedBox = rawCand.box2d;
        let stabilizedId = rawCand.id;

        if (sameStationaryView) {
          const normLabel = rawCand.label.trim().toLowerCase();
          const matchedPrev = prevTags.find((pt) => {
            if (usedPrevIds.has(pt.id)) return false;
            const prevMatchedId = pt.candidate?.matchedExistingItemId ?? null;
            const currMatchedId = rawCand.matchedExistingItemId ?? null;
            if (prevMatchedId && currMatchedId && prevMatchedId === currMatchedId) {
              return true;
            }
            const iou = computeBoxIoU(pt.box2d, rawCand.box2d);
            if (iou >= 0.35) return true;
            return pt.label.trim().toLowerCase() === normLabel && iou >= 0.15;
          });

          if (matchedPrev) {
            usedPrevIds.add(matchedPrev.id);
            stabilizedBox = matchedPrev.box2d;
            stabilizedId = matchedPrev.id;
          }
        }

        const cand: ScoutCandidate = {
          ...rawCand,
          id: stabilizedId,
          box2d: stabilizedBox,
        };

        const { tag, overlay } = describeCandidateWorldTag(
          cand,
          cand.box2d,
          activeFocusRef.current
        );
        overlays.push(overlay);
        nextTags.push(tag);
      }

      if (detailSpot?.box) {
        overlays.push({
          box: detailSpot.box,
          label: 'Closer Detail Spot',
          color: '#1B4D89',
          variant: 'detail',
          hideLabelPill: false,
        });
      }

      const greenBoxes = nextTags.filter(
        (t) => t.status === 'focusing' || t.status === 'researching'
      ).length;
      const completedBoxes = nextTags.filter((t) => t.status === 'completed').length;
      const prevMeta = pinnedTraceMetaRef.current;
      const wasVisible = overlaysVisibleRef.current && Boolean(prevMeta);
      if (
        !wasVisible ||
        prevMeta!.boxes !== nextTags.length ||
        prevMeta!.greenBoxes !== greenBoxes ||
        prevMeta!.completedBoxes !== completedBoxes
      ) {
        logBoxTrace('pinned', {
          boxes: nextTags.length,
          greenBoxes,
          completedBoxes,
          prevBoxes: prevMeta?.boxes ?? 0,
          sameView: sameStationaryView,
          hasFocus: Boolean(activeFocusRef.current),
          stage: stageRef.current,
        });
      }
      pinnedTraceMetaRef.current = {
        pinnedAtMs: wasVisible ? prevMeta!.pinnedAtMs : Date.now(),
        boxes: nextTags.length,
        greenBoxes,
        completedBoxes,
      };

      cancelPendingFadeClear();
      const nextAnchor = sameStationaryView ? prevAnchor : liveGray ?? refGray64;
      pinnedAnchorGrayRef.current = nextAnchor;
      lastPanWatchGrayRef.current = liveGray ?? refGray64;
      liveOverlayBoxesRef.current = overlays;
      setFloatingTags(nextTags);
      paintOverlay(overlays, showArrowToPrimary);
      setOverlaysVisible(true);
      return true;
    },
    [
      cancelPendingFadeClear,
      clearLiveBoxesOnly,
      clearScoutSceneMemory,
      describeCandidateWorldTag,
      fadeOutLiveBoxesOnly,
      logBoxTrace,
      paintOverlay,
    ]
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
      const now = Date.now();
      const existingFocus = activeFocusRef.current;
      if (existingFocus) {
        const incomingMatchedId = candidate.matchedExistingItemId ?? null;
        const sameLabelAndSpot =
          candidate.label.trim().toLowerCase() ===
            existingFocus.candidate.label.trim().toLowerCase() &&
          computeBoxIoU(candidate.box2d, existingFocus.candidate.box2d) >= 0.35;
        const isSameAlreadyFocused =
          candidate.id === existingFocus.candidate.id ||
          (Boolean(incomingMatchedId) &&
            (incomingMatchedId === existingFocus.jobId ||
              incomingMatchedId === existingFocus.matchedSavedId)) ||
          sameLabelAndSpot;
        if (isSameAlreadyFocused) {
          return;
        }
      }

      // Cancel any older pre-tap AI request still in flight so a late response never hijacks the user's choice.
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
      clearScoutSceneMemory();

      const siblingCandidates: ScoutCandidate[] = overlaysVisibleRef.current
        ? floatingTagsRef.current
            .filter(
              (t) =>
                Boolean(t.candidate) &&
                t.id !== candidate.id &&
                computeBoxIoU(t.box2d, candidate.box2d) < 0.65
            )
            .map((t) => ({
              ...t.candidate!,
              box2d: t.box2d,
            }))
        : [];

      setErrorBanner(null);
      onClearBgErrorRef.current();

      const boxArea = getBoxAreaRatio(candidate.box2d);
      const preferCropForSmallDistantTap =
        boxArea < 0.20 && Boolean(candidate.cropDataUrl);

      let photoUrl = preferCropForSmallDistantTap
        ? candidate.cropDataUrl!
        : frame?.dataUrl || '';
      let photoSharpness = preferCropForSmallDistantTap
        ? candidate.cropSharpness ?? frame?.sharpness ?? 0
        : frame
          ? resolveObjectSharpness(candidate, frame.sharpness)
          : 0;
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
          smallGray = recentBuffered.smallGray;
          refGray64 = recentBuffered.gray64 ?? liveGray;
        } else if (clean.dataUrl) {
          photoUrl = clean.dataUrl;
          photoSharpness = clean.sharpness;
          smallGray = clean.smallGray;
          refGray64 = liveGray;
        } else if (candidate.cropDataUrl) {
          photoUrl = candidate.cropDataUrl;
          photoSharpness = candidate.cropSharpness ?? 0;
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

      const matchedId = candidate.matchedExistingItemId ?? null;
      const isAlreadyInFlight = queueRef.current.isInFlightJobId(matchedId);
      const existingSaved = resolveSavedItemForId(matchedId);

      let jobId: string | null = null;
      let matchedSavedId: string | null = null;
      let heading = `Captured: ${candidate.label}`;
      let text =
        candidate.needsCloserLook && candidate.closerHint
          ? `${candidate.closerHint} Or keep looking around — we are saving its story to your History List.`
          : 'No need to wait here — keep looking around while we save its story to your History List, or move closer for another angle.';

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
            matchedExistingItemId: existingSaved.id,
            initialPhoto: { dataUrl: photoUrl, sharpness: photoSharpness, isDetail: false },
            photoOnly: true,
            replaceExistingHero: true,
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
          matchedExistingItemId: null,
          initialPhoto: { dataUrl: photoUrl, sharpness: photoSharpness, isDetail: false },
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
        lastUpdatedAtMs: now,
      };
      activeFocusRef.current = focusSession;
      setCapturedPhotos(firstPreview);
      burstBufferRef.current.clear();

      const syncedCandidate: ScoutCandidate = {
        ...focusSession.candidate,
        matchedExistingItemId: jobId ?? matchedSavedId ?? candidate.matchedExistingItemId,
      };
      pinSteadyCandidates(
        [syncedCandidate, ...siblingCandidates],
        refGray64,
        false,
        candidate.needsCloserLook && candidate.detailBox2d
          ? { box: candidate.detailBox2d }
          : null,
        false
      );

      guidanceLockedUntilRef.current = now + MIN_GUIDANCE_DWELL_MS;
      pendingGuideResetRef.current = false;
      setStage('tagged-live');
      setGuidanceHeading(heading);
      setGuidanceText(text);
    },
    [clearScoutSceneMemory, pinSteadyCandidates, releaseActiveFocus, resolveSavedItemForId]
  );

  const appendFollowUpPhotoToActiveFocus = useCallback(
    (params: {
      focus: ActiveFocusSession;
      fullFrameUrl: string;
      scoutFrameUrl: string;
      frameSharpness: number;
      frameHash: string;
      refGray64: Uint8Array;
      isDetail: boolean;
      feedback?: string;
      trackedItems: ScoutCandidate[];
    }): boolean => {
      const { focus } = params;
      if (!params.fullFrameUrl) {
        return false;
      }
      if (params.isDetail && focus.photos.length >= MAX_FOCUS_CLUSTER_PHOTOS) {
        return false;
      }
      const effectiveSharpness = resolveObjectSharpness(
        params.trackedItems[0],
        params.frameSharpness
      );
      if (effectiveSharpness < MIN_SCOUT_SHARPNESS) {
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
        effectiveSharpness <= focus.bestOverviewSharpness + 3
      ) {
        return false;
      }

      const now = Date.now();
      const followUpPhoto = {
        dataUrl: params.fullFrameUrl,
        sharpness: effectiveSharpness,
        isDetail: params.isDetail,
      };

      if (focus.jobId && queueRef.current.hasJob(focus.jobId)) {
        queueRef.current.attachCloseUpPhoto(focus.jobId, followUpPhoto, {
          replacePreviousOverview: !params.isDetail,
        });
      } else {
        const targetId =
          focus.matchedSavedId ?? queueRef.current.getSavedItemId(focus.jobId);
        focus.jobId = queueRef.current.enqueue({
          user: userRef.current,
          house: houseRef.current,
          workingTitle: focus.candidate.label,
          visualSummary: focus.candidate.visualSummary || focus.candidate.label,
          preliminarySummary:
            focus.candidate.preliminarySummary ||
            focus.candidate.visualSummary ||
            focus.candidate.label,
          matchedExistingItemId: targetId,
          initialPhoto: followUpPhoto,
          ...(!params.isDetail ? { replaceExistingHero: true } : {}),
        });
      }

      if (params.frameHash) {
        focus.capturedHashes.push(params.frameHash);
      }
      if (!params.isDetail) {
        focus.bestOverviewSharpness = Math.max(focus.bestOverviewSharpness, effectiveSharpness);
        if (params.scoutFrameUrl) {
          focus.referenceScoutFrameUrl = params.scoutFrameUrl;
        }
      }
      focus.lastUpdatedAtMs = now;

      const existingOverviewIdx = !params.isDetail
        ? focus.photos.findIndex((p) => !p.isDetail)
        : -1;
      const nextNum =
        !params.isDetail && existingOverviewIdx >= 0
          ? existingOverviewIdx + 1
          : focus.photos.length + 1;
      if (!params.isDetail && existingOverviewIdx >= 0) {
        const upgradedOverview: CapturedPreviewPhoto = {
          id: `shot_${now}_${nextNum}`,
          dataUrl: params.fullFrameUrl,
          label: `Clearer picture ${nextNum} of ${focus.candidate.label}`,
          isDetail: false,
        };
        const updatedPhotos = [...focus.photos];
        updatedPhotos[existingOverviewIdx] = upgradedOverview;
        focus.photos = updatedPhotos;
      } else {
        const nextPreview: CapturedPreviewPhoto = {
          id: `shot_${now}_${nextNum}`,
          dataUrl: params.fullFrameUrl,
          label: params.isDetail
            ? `Detail picture ${nextNum} of ${focus.candidate.label}`
            : `Clearer picture ${nextNum} of ${focus.candidate.label}`,
          isDetail: params.isDetail,
        };
        focus.photos = [...focus.photos, nextPreview];
      }
      setCapturedPhotos(focus.photos);

      const primaryBoxCandidate: ScoutCandidate = params.trackedItems[0]
        ? {
            ...params.trackedItems[0],
            label: focus.candidate.label,
            matchedExistingItemId: focus.jobId ?? focus.matchedSavedId,
          }
        : {
            ...focus.candidate,
            box2d: [140, 140, 860, 860],
            matchedExistingItemId: focus.jobId ?? focus.matchedSavedId,
          };

      const prevBoxesBeforeFollowup = pinnedTraceMetaRef.current?.boxes ?? 0;
      const prevGreenBeforeFollowup = pinnedTraceMetaRef.current?.greenBoxes ?? 0;
      const pinnedOk = pinSteadyCandidates(
        [primaryBoxCandidate],
        params.refGray64,
        false,
        null,
        true
      );
      logBoxTrace('followup_photo', {
        kind: params.isDetail ? 'new_clue' : 'better_overview',
        prevBoxes: prevBoxesBeforeFollowup,
        prevGreen: prevGreenBeforeFollowup,
        scoutBoxes: params.trackedItems.length,
        pinnedOk,
        photoCount: focus.photos.length,
      });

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
    [logBoxTrace, pinSteadyCandidates]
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
          itemsRef.current,
          queueRef.current.getInFlightCatalog(),
          activeFocusContext
        );
        if (flowTokenRef.current !== myToken) {
          clearScoutSceneMemory();
          return;
        }

        const withCrops = result.items.map((item) => {
          if (!params.cropSnapshot) {
            return item;
          }
          try {
            const cropped = cropNormalizedBoxWithSharpness(params.cropSnapshot, item.box2d, 0.14);
            return {
              ...item,
              cropDataUrl: cropped.dataUrl,
              cropSharpness: cropped.sharpness,
            };
          } catch {
            return item;
          }
        });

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
              { model: result.modelUsed }
            );
          }

          // Never erase already-pinned tags if a background re-check comes back empty while the camera is still aimed at the same view!
          const emptyPan =
            overlaysVisibleRef.current &&
            floatingTagsRef.current.length > 0 &&
            pinnedAnchorGrayRef.current
              ? inspectCameraPanFromAnchor(
                  pinnedAnchorGrayRef.current,
                  params.refGray64,
                  TRACKER_GRID_SIZE
                )
              : null;
          const stillAimedAtPinnedView = Boolean(emptyPan && !emptyPan.panned);
          if (stillAimedAtPinnedView) {
            const prevMeta = pinnedTraceMetaRef.current;
            logBoxTrace('empty_scout_kept', {
              msVisible: prevMeta ? Math.max(0, Date.now() - prevMeta.pinnedAtMs) : 0,
              boxes: prevMeta?.boxes ?? floatingTagsRef.current.length,
              greenBoxes: prevMeta?.greenBoxes ?? 0,
              hasFocus: Boolean(liveFocus),
              relation,
              emptyStreak: consecutiveEmptyScoutsRef.current,
            });
            return;
          }

          // Keep activeFocusRef intact on empty frames (e.g., setting phone on table to use two hands to flip a heavy bowl!).
          fadeOutLiveBoxesOnly('cleared_empty_scout', {
            relation,
            emptyStreak: consecutiveEmptyScoutsRef.current,
            corners: emptyPan?.cornerCount ?? -1,
            stillCorners: emptyPan?.stationaryCornerCount ?? -1,
            changedTiles: emptyPan?.changedTilesCount ?? -1,
          });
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

        const focusLinkId = liveFocus ? liveFocus.jobId ?? liveFocus.matchedSavedId : null;
        const linkedCrops =
          liveFocus &&
          focusLinkId &&
          relation !== 'switched_to_new_item' &&
          relation !== 'pulled_back_exploring'
            ? withCrops.map((c) => {
                if (c.matchedExistingItemId) return c;
                const sameLabel =
                  c.label.trim().toLowerCase() ===
                  liveFocus.candidate.label.trim().toLowerCase();
                const iou = computeBoxIoU(c.box2d, liveFocus.candidate.box2d);
                if (
                  (relation === 'same_item_unchanged' &&
                    (withCrops.length === 1 || sameLabel || iou >= 0.25)) ||
                  (sameLabel && iou >= 0.30)
                ) {
                  return { ...c, matchedExistingItemId: focusLinkId };
                }
                return c;
              })
            : withCrops;

        const rawDecision = classifyCandidateSelection(linkedCrops);
        const primaryObjectTooBlurry =
          rawDecision.mode === 'auto-lock' &&
          Boolean(rawDecision.primary) &&
          resolveObjectSharpness(rawDecision.primary, params.frameSharpness) < MIN_SCOUT_SHARPNESS;
        const decision = primaryObjectTooBlurry
          ? {
              ...rawDecision,
              mode: 'guide-closer' as const,
              guidanceText: `Hold steady a moment for a clear picture of the ${rawDecision.primary!.label}.`,
            }
          : rawDecision;

        // 2. Still pointing at the same angle of the active item (e.g., setting it back down) with no new unfound dominant target.
        if (liveFocus && relation === 'same_item_unchanged' && decision.mode !== 'auto-lock') {
          const pinned = pinSteadyCandidates(
            decision.candidates,
            params.refGray64,
            false,
            null,
            true
          );
          if (pinned) {
            setStage('tagged-live');
          }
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

        // 4. Exploring ("Free Guy Glasses") — only release active focus when Gemini confirms the user
        // pulled back wide / switched items, or panned to a view where the focused item is no longer present.
        if (liveFocus) {
          const focusLabelNorm = liveFocus.candidate.label.trim().toLowerCase();
          const focusStillInCandidates = decision.candidates.some((c) => {
            const mId = c.matchedExistingItemId ?? null;
            return (
              c.id === liveFocus.candidate.id ||
              (Boolean(mId) && (mId === liveFocus.jobId || mId === liveFocus.matchedSavedId)) ||
              c.label.trim().toLowerCase() === focusLabelNorm
            );
          });
          if (
            relation === 'pulled_back_exploring' ||
            relation === 'switched_to_new_item' ||
            (!focusStillInCandidates && relation !== 'same_item_unchanged')
          ) {
            releaseActiveFocus();
          }
        }

        // Quietly sharpen an already-saved item's cover photo if the user leaned closely into it alone.
        if (
          !activeFocusRef.current &&
          decision.candidates.length === 1 &&
          decision.candidates[0].matchedExistingItemId &&
          getBoxAreaRatio(decision.candidates[0].box2d) >= 0.30
        ) {
          const saved = resolveSavedItemForId(
            decision.candidates[0].matchedExistingItemId
          );
          const candidateSharpness = resolveObjectSharpness(
            decision.candidates[0],
            params.frameSharpness
          );
          if (saved && candidateSharpness > saved.heroPhotoSharpness + 6) {
            queueRef.current.enqueue({
              user: userRef.current,
              house: houseRef.current,
              workingTitle: saved.title,
              visualSummary: decision.candidates[0].visualSummary || saved.visualSummary,
              preliminarySummary:
                decision.candidates[0].preliminarySummary || saved.visualSummary,
              matchedExistingItemId: saved.id,
              initialPhoto: {
                dataUrl: params.fullFrameUrl,
                sharpness: candidateSharpness,
                isDetail: false,
              },
              photoOnly: true,
              replaceExistingHero: true,
            });
          }
        }

        const showArrow = decision.mode === 'guide-closer';
        const pinned = pinSteadyCandidates(
          decision.candidates,
          params.refGray64,
          showArrow,
          null,
          true
        );
        if (!pinned) {
          if (!activeFocusRef.current) {
            setStage('scouting');
          }
          return;
        }

        guideCloserStartedAtRef.current = Date.now();
        pendingGuideResetRef.current = false;
        setStage(activeFocusRef.current ? 'tagged-live' : 'guide-closer');

        if (!activeFocusRef.current) {
          const unfoundCount = decision.candidates.filter(
            (c) => !c.matchedExistingItemId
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
          model: getActiveModelNames().stage2Coach,
        });
        recoverToScoutingOnError(
          'Could Not Check View',
          err,
          {
            whatHappened: 'We could not check this view yet.',
            howToFix: 'Please hold steady and try again.',
          },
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
      clearScoutSceneMemory,
      fadeOutLiveBoxesOnly,
      focusOnCandidate,
      logBoxTrace,
      pinSteadyCandidates,
      recoverToScoutingOnError,
      releaseActiveFocus,
      resolveSavedItemForId,
    ]
  );

  // Calm 180ms camera-pan watcher: keeps pinned tags completely still while the camera is steady
  // (ignoring people moving in front of the lens and gentle handheld reach-to-tap sway)
  // and fades tags out smoothly after sustained pan motion.
  useEffect(() => {
    if (
      !isActive ||
      !overlaysVisible ||
      (stage !== 'guide-closer' && stage !== 'tagged-live')
    ) {
      return;
    }

    let consecutivePanTicks = 0;

    const handleCameraPanned = (extra: Record<string, number | boolean | string>) => {
      // Fade out only 2D boxes; keep activeFocusRef so hand movement while flipping an object never loses focus!
      fadeOutLiveBoxesOnly('cleared_pan_watcher', extra);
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

    const panWatchTimer = window.setInterval(() => {
      const gray64 = frameCaptureRef.current.sampleGray64FromVideo();
      if (!gray64) return;

      const stepDelta = lastPanWatchGrayRef.current
        ? computeFrameDelta(lastPanWatchGrayRef.current, gray64)
        : 0;
      lastPanWatchGrayRef.current = gray64;

      const anchor = pinnedAnchorGrayRef.current;
      const panStats = anchor
        ? inspectCameraPanFromAnchor(anchor, gray64, TRACKER_GRID_SIZE)
        : null;
      const panned = panStats ? panStats.panned : stepDelta >= WHIP_PAN_STEP_DELTA;

      if (panned) {
        consecutivePanTicks += 1;
        if (stepDelta >= WHIP_PAN_STEP_DELTA || consecutivePanTicks >= 2) {
          handleCameraPanned({
            stepDelta: Math.round(stepDelta * 10) / 10,
            panTicks: consecutivePanTicks,
            corners: panStats?.cornerCount ?? -1,
            stillCorners: panStats?.stationaryCornerCount ?? -1,
            changedTiles: panStats?.changedTilesCount ?? -1,
          });
        }
      } else {
        consecutivePanTicks = 0;
      }
    }, PAN_WATCH_INTERVAL_MS);

    return () => window.clearInterval(panWatchTimer);
  }, [clearScoutSceneMemory, fadeOutLiveBoxesOnly, isActive, overlaysVisible, stage]);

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
      if (currentStage === 'outside-house-blocked') {
        return;
      }

      const tickNow = Date.now();
      const gray64 = frameCaptureRef.current.sampleGray64FromVideo();
      if (!gray64) {
        return;
      }

      const delta = lastGrayRef.current ? computeFrameDelta(lastGrayRef.current, gray64) : 0;
      lastGrayRef.current = gray64;

      const accelDelta = latestAccelDeltaRef.current;
      latestAccelDeltaRef.current = 0;

      const restStatus = restDetectorRef.current.update(delta, tickNow, accelDelta);
      if (restStatus.justPaused) {
        clearAllTrackingAndFocus('cleared_resting_pause');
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

      if (delta < MAX_SETTLED_FRAME_DELTA) {
        const probe = frameCaptureRef.current.sampleSharpness960();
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
      } else {
        burstBufferRef.current.clear();
      }

      const hasFocus = Boolean(activeFocusRef.current);
      const hasPinnedExploringTags =
        !hasFocus && overlaysVisibleRef.current && stageRef.current === 'guide-closer';

      if (
        !scoutInFlightRef.current &&
        delta < MAX_SETTLED_FRAME_DELTA &&
        burstBufferRef.current.size >= 2 &&
        now - lastScoutAtRef.current > SCOUT_COOLDOWN_MS &&
        (!hasPinnedExploringTags || now - guideCloserStartedAtRef.current >= 2_800) &&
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

        // While tags are already pinned in Exploring, only re-scout on a substantial change (e.g. leaning way in);
        // while Focusing, stay sensitive so flipping an item over triggers briskly.
        const hashThreshold = hasFocus ? 5 : hasPinnedExploringTags ? 9 : 6;
        const isNewScene = sceneHashDistance(hash, lastScoutHashRef.current) >= hashThreshold;

        const retryWaitMs =
          consecutiveEmptyScoutsRef.current <= 2 ? EMPTY_SCOUT_RETRY_MS : EMPTY_SCOUT_RETRY_MS * 2;
        const shouldRetryUntaggedView =
          !hasFocus &&
          !overlaysVisibleRef.current &&
          stageRef.current === 'scouting' &&
          !isNewScene &&
          now - lastScoutAtRef.current >= retryWaitMs;

        if (isNewScene) {
          consecutiveEmptyScoutsRef.current = 0;
        }

        if (isNewScene || shouldRetryUntaggedView) {
          const fullFrameUrl = materializeFrameDataUrl(best);
          if (!fullFrameUrl) return;
          const { scoutFrameUrl: derivedScout, cropSnapshot } =
            frameCaptureRef.current.buildScoutFrameAndCropFromBest();
          const scoutFrameUrl = derivedScout || fullFrameUrl;

          lastScoutHashRef.current = hash;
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
    overlaysVisible,
    errorBanner,
    handlePageHiddenReset,
    wakeAndResetScanStateAfterSleep,
    handleProximityBlocked,
    handleProximityAllowed,
    handleProximityError,
    handleSelectFloatingTag,
    repaintCurrentOverlays,
  };
}
