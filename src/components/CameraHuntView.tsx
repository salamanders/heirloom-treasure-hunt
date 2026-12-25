import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BoundingBox2D,
  CloserLookGuidance,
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
  computeCoverCropRect,
  computeFrameDelta,
  computeLaplacianSharpness,
  computePointerArrowEndpoints,
  computeScenePerceptualHash,
  cropNormalizedBoxToDataUrl,
  extractSmallGrayscale,
  getBoxAreaRatio,
  sampleSourceCropToGray,
  sceneHashDistance,
} from '../vision/frameAnalyzer';
import {
  CameraRestartLimiter,
  didTimerJumpAcrossSleep,
  evaluateCameraStreamHealth,
  isCameraPermissionError,
  openRearCameraWithFallback,
  stopMediaStream,
} from '../vision/cameraLifecycle';
import {
  MIN_VISUAL_DETAIL_SCORE,
  MultiPatchTracker,
  OnDeviceSceneEmbedder,
  RollingGrayBreadcrumbBuffer,
  computeVisualDetailScore,
} from '../vision/onDeviceVision';
import {
  inspectCloserWithGemini,
  researchStoryWithGemini,
  scoutRoomWithGemini,
} from '../services/aiCascade';
import {
  checkScanProximity,
  requestBrowserCoordinates,
  saveOrMergeHouseTreasure,
} from '../services/houseService';
import { getActiveModelNames } from '../services/firebase';
import { filterSharpPhotoSet } from '../services/treasureMerge';
import { logClientError, logClientWarn } from '../services/clientLogger';
import {
  isCameraStartReady,
  isTransientCameraStartError,
  type ProximityGateStatus,
} from '../vision/cameraStartup';
import { BottomActionBar } from './BottomActionBar';
import { MultiItemCropPicker } from './MultiItemCropPicker';
import { TreasureStoryCard } from './TreasureStoryCard';

const MIN_GUIDANCE_DWELL_MS = 8_000;
const MIN_GUIDE_BOX_LOCK_MS = 900;
const SCOUT_COOLDOWN_MS = 2_000;
const EMPTY_SCOUT_RETRY_MS = 6_500;
const CLOSER_READ_HEADSTART_MS = 5_000;
const CLOSER_AUTO_RESEARCH_MS = 16_000;
const TRACKER_GRID_SIZE = 64;
const TRACKER_WHIP_PAN_DELTA = 32;
const MIN_SCOUT_SHARPNESS = 20;
const MIN_CLOSEUP_SHARPNESS = 42;
const INITIAL_GUIDE_HEADING = 'Looking Around the Room';
const INITIAL_GUIDE_TEXT =
  'Point your camera steadily at a wall, shelf, or piece of furniture to look for interesting old items.';

interface CameraHuntViewProps {
  user: UserProfile;
  house: HouseMembership;
  treasures: TreasureRecord[];
  onTreasuresUpdated: (nextList: TreasureRecord[]) => void;
  onViewLeaderboard: () => void;
  onOpenInvite: () => void;
}

interface OverlayBox {
  box: BoundingBox2D;
  label: string;
  color: string;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Draws a calm, Google-Maps-style pointer arrow strictly inside screen margins.
 * Zero audio or flashing.
 */
function drawPointerArrow(
  ctx: CanvasRenderingContext2D,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  color: string
) {
  const dx = toX - fromX;
  const dy = toY - fromY;
  const len = Math.hypot(dx, dy);
  if (len < 24) return;

  const angle = Math.atan2(dy, dx);
  const endX = toX - Math.cos(angle) * 10;
  const endY = toY - Math.sin(angle) * 10;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#FFFDF8';
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(fromX, fromY);
  ctx.lineTo(endX, endY);
  ctx.stroke();

  ctx.strokeStyle = color;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(fromX, fromY);
  ctx.lineTo(endX, endY);
  ctx.stroke();

  const headLen = 18;
  ctx.fillStyle = color;
  ctx.strokeStyle = '#FFFDF8';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(toX, toY);
  ctx.lineTo(
    toX - headLen * Math.cos(angle - Math.PI / 6),
    toY - headLen * Math.sin(angle - Math.PI / 6)
  );
  ctx.lineTo(
    toX - headLen * Math.cos(angle + Math.PI / 6),
    toY - headLen * Math.sin(angle + Math.PI / 6)
  );
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function drawOverlays(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  boxes: OverlayBox[],
  showArrowToPrimary: boolean
) {
  if (boxes.length === 0) return;

  boxes.forEach((entry, idx) => {
    const [ymin, xmin, ymax, xmax] = entry.box;
    const x = (xmin / 1000) * width;
    const y = (ymin / 1000) * height;
    const w = ((xmax - xmin) / 1000) * width;
    const h = ((ymax - ymin) / 1000) * height;

    ctx.save();
    ctx.strokeStyle = '#FFFDF8';
    ctx.lineWidth = 9;
    drawRoundedRect(ctx, x, y, w, h, 14);
    ctx.stroke();

    ctx.strokeStyle = entry.color;
    ctx.lineWidth = 4.5;
    drawRoundedRect(ctx, x, y, w, h, 14);
    ctx.stroke();

    ctx.font = 'bold 20px "Atkinson Hyperlegible", system-ui, sans-serif';
    const maxPillWidth = Math.max(80, width - 40);
    const textWidth = Math.min(maxPillWidth, ctx.measureText(entry.label).width + 24);
    const pillX = Math.max(20, Math.min(width - textWidth - 20, x));
    const pillY = y >= 52 ? y - 42 : Math.min(height - 48, Math.max(16, y + h + 8));

    ctx.fillStyle = '#231B15';
    drawRoundedRect(ctx, pillX, pillY, textWidth, 34, 8);
    ctx.fill();
    ctx.strokeStyle = '#FFFDF8';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = '#FFFDF8';
    ctx.textBaseline = 'middle';
    ctx.fillText(entry.label, pillX + 12, pillY + 17, textWidth - 24);
    ctx.restore();

    if (showArrowToPrimary && idx === 0) {
      const endpoints = computePointerArrowEndpoints(entry.box, width, height);
      if (endpoints) {
        drawPointerArrow(
          ctx,
          endpoints.fromX,
          endpoints.fromY,
          endpoints.toX,
          endpoints.toY,
          entry.color
        );
      }
    }
  });
}

export function CameraHuntView({
  user,
  house,
  treasures,
  onTreasuresUpdated,
  onViewLeaderboard,
  onOpenInvite,
}: CameraHuntViewProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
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
  const trackedCandidateRef = useRef<ScoutCandidate | null>(null);
  const trackedCandidatesByIdRef = useRef<Map<string, ScoutCandidate>>(new Map());

  const lastAccelMagRef = useRef<number | null>(null);
  const latestAccelDeltaRef = useRef<number>(0);

  const capturedPhotosRef = useRef<
    Array<{ dataUrl: string; sharpness: number; isDetail?: boolean }>
  >([]);
  const guidingCloserStartedAtRef = useRef<number>(0);
  const closerBaselineCapturedRef = useRef<boolean>(false);
  const closerBaselineHashRef = useRef<string>('');
  const closerBaselineEmbeddingRef = useRef<Float32Array | null>(null);

  const flowTokenRef = useRef<number>(0);
  const watchdogRef = useRef<{
    startedAt: number;
    ticks: number;
    minDelta: number;
    maxDelta: number;
    lastDelta: number;
  }>({
    startedAt: Date.now(),
    ticks: 0,
    minDelta: Number.POSITIVE_INFINITY,
    maxDelta: 0,
    lastDelta: -1,
  });

  const cameraRequestTokenRef = useRef<number>(0);
  const cameraStartPromiseRef = useRef<Promise<void> | null>(null);
  const cameraPermissionDeniedRef = useRef<boolean>(false);
  const intentionalCameraStopRef = useRef<boolean>(false);
  const wasBackgroundedRef = useRef<boolean>(false);
  const cameraRestartLimiterRef = useRef(new CameraRestartLimiter(3, 12_000));
  const ensureCameraHealthyRef = useRef<
    ((reason: string, options?: { forceRestart?: boolean; allowRetryAfterDenied?: boolean }) => void) | null
  >(null);
  const lastSampleTickAtRef = useRef<number>(0);
  const consecutiveNullFramesRef = useRef<number>(0);

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [stage, setStage] = useState<HuntStage>('scouting');
  const stageRef = useRef<HuntStage>('scouting');
  stageRef.current = stage;
  const [guidanceHeading, setGuidanceHeading] = useState(INITIAL_GUIDE_HEADING);
  const [guidanceText, setGuidanceText] = useState(INITIAL_GUIDE_TEXT);
  const [scoutCandidates, setScoutCandidates] = useState<ScoutCandidate[]>([]);
  const [chosenCandidate, setChosenCandidate] = useState<ScoutCandidate | null>(null);
  const [closerGuidance, setCloserGuidance] = useState<CloserLookGuidance | null>(null);
  const [frozenPhotoUrl, setFrozenPhotoUrl] = useState<string | null>(null);
  const [savedStory, setSavedStory] = useState<TreasureRecord | null>(null);
  const [proximityDistance, setProximityDistance] = useState<number | null>(null);
  const [proximityStatus, setProximityStatus] = useState<ProximityGateStatus>('checking');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const isSheetStage =
    stage === 'outside-house-blocked' ||
    stage === 'crop-picker' ||
    (stage === 'story-card' && Boolean(savedStory));

  const resetWatchdog = useCallback(() => {
    watchdogRef.current = {
      startedAt: Date.now(),
      ticks: 0,
      minDelta: Number.POSITIVE_INFINITY,
      maxDelta: 0,
      lastDelta: -1,
    };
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
      const accelMag = Math.hypot(ax, ay, az);
      const rotMag = Math.hypot(rx, ry, rz) * 0.05;
      const combined = accelMag + rotMag;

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

  // Paints ONLY the transparent overlay canvas aligned to the visible object-fit: cover viewport.
  const paintOverlayCanvas = useCallback((boxes: OverlayBox[], showArrow: boolean) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rect = canvas.getBoundingClientRect();
    const cssW = Math.round(rect.width) || 360;
    const cssH = Math.round(rect.height) || 480;
    const scale = 960 / Math.max(cssW, cssH, 1);
    const targetW = Math.max(240, Math.round(cssW * scale));
    const targetH = Math.max(240, Math.round(cssH * scale));

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (boxes.length > 0) {
      drawOverlays(ctx, canvas.width, canvas.height, boxes, showArrow);
    }
  }, []);

  const clearScoutSceneMemory = useCallback(() => {
    lastScoutHashRef.current = '';
    lastScoutEmbeddingRef.current = null;
    lastScoutAtRef.current = 0;
  }, []);

  const clearOverlayAndTracker = useCallback(() => {
    multiTrackerRef.current.clear();
    lastTrackerGrayRef.current = null;
    liveOverlayBoxesRef.current = [];
    trackedCandidateRef.current = null;
    trackedCandidatesByIdRef.current.clear();
    paintOverlayCanvas([], false);
  }, [paintOverlayCanvas]);

  // Clear overlays whenever we leave the live-guidance or steady-inspection stages.
  useEffect(() => {
    if (stage !== 'guide-closer' && stage !== 'guiding-closer' && stage !== 'inspecting') {
      paintOverlayCanvas([], false);
    }
  }, [paintOverlayCanvas, stage]);

  // Computes the visible source crop from <video> matching CSS object-fit: cover.
  const getVisibleVideoCrop = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }
    const viewW = video.clientWidth || 360;
    const viewH = video.clientHeight || 480;
    return {
      video,
      crop: computeCoverCropRect(video.videoWidth, video.videoHeight, viewW, viewH),
      viewW,
      viewH,
    };
  }, []);

  // Fast 64x64 grayscale sampler of the exact visible object-fit: cover crop.
  const sampleGray64FromVideo = useCallback((): Uint8Array | null => {
    const visible = getVisibleVideoCrop();
    if (!visible) return null;
    const { video, crop } = visible;
    return sampleSourceCropToGray(
      video,
      crop.sx,
      crop.sy,
      crop.sw,
      crop.sh,
      TRACKER_GRID_SIZE
    );
  }, [getVisibleVideoCrop]);

  // Draws the visible object-fit: cover crop onto a new canvas without encoding or scoring.
  const captureViewportCanvas = useCallback(
    (maxDim: number = 960): HTMLCanvasElement | null => {
      const visible = getVisibleVideoCrop();
      if (!visible) return null;

      const { video, crop, viewW, viewH } = visible;
      const scale = maxDim / Math.max(viewW, viewH, 1);
      const tempCanvas = document.createElement('canvas');
      tempCanvas.width = Math.max(240, Math.round(viewW * scale));
      tempCanvas.height = Math.max(240, Math.round(viewH * scale));
      const ctx = tempCanvas.getContext('2d');
      if (!ctx) return null;

      ctx.drawImage(
        video,
        crop.sx,
        crop.sy,
        crop.sw,
        crop.sh,
        0,
        0,
        tempCanvas.width,
        tempCanvas.height
      );
      return tempCanvas;
    },
    [getVisibleVideoCrop]
  );

  // Captures a crisp JPEG matching the exact visible viewport aspect ratio (max 960px longest side).
  const captureCleanFrame = useCallback((): {
    dataUrl: string;
    sharpness: number;
    smallGray: Uint8Array;
  } => {
    const tempCanvas = captureViewportCanvas(960);
    const ctx = tempCanvas?.getContext('2d');
    if (!tempCanvas || !ctx) {
      return { dataUrl: '', sharpness: 0, smallGray: new Uint8Array(0) };
    }

    let clarity = 72;
    try {
      const imgData = ctx.getImageData(0, 0, tempCanvas.width, tempCanvas.height);
      clarity = computeLaplacianSharpness(imgData.data, tempCanvas.width, tempCanvas.height);
    } catch {
      // default fallback
    }
    return {
      dataUrl: tempCanvas.toDataURL('image/jpeg', 0.84),
      sharpness: clarity,
      smallGray: extractSmallGrayscale(tempCanvas),
    };
  }, [captureViewportCanvas]);

  const recoverToScoutingOnError = useCallback(
    (heading: string, err: unknown, fallbackMsg: string, resetStage: boolean = true) => {
      const msg = err instanceof Error ? err.message : fallbackMsg;
      setFrozenPhotoUrl(null);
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

  // Check 150m house proximity once per house mount before allowing camera startup or saving treasures.
  useEffect(() => {
    let active = true;
    setProximityStatus('checking');
    (async () => {
      try {
        const coords = await requestBrowserCoordinates();
        const check = await checkScanProximity({ houseId: house.houseId }, coords);
        if (!active) return;
        setProximityDistance(check.distanceMeters);
        if (!check.allowed) {
          setProximityStatus('blocked');
          clearOverlayAndTracker();
          setStage('outside-house-blocked');
          setGuidanceHeading('Outside the Family House Area');
          setGuidanceText(
            `You are about ${check.distanceMeters} meters from ${house.nickname}. Scanning new items only works within 150 meters of the house, so nobody can peek at a neighbor's things.`
          );
        } else {
          setProximityStatus('allowed');
          setStage((prev) => {
            if (prev === 'outside-house-blocked') {
              setGuidanceHeading('Back Inside the Family House');
              setGuidanceText('Location confirmed. Ready to look around for treasures.');
              resetWatchdog();
              return 'scouting';
            }
            return prev;
          });
        }
      } catch (err) {
        if (!active) return;
        setProximityStatus('error');
        logClientError('scan_proximity_check', err, { houseId: house.houseId });
        setErrorBanner(
          err instanceof Error ? err.message : 'Could not verify distance from the house.'
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [clearOverlayAndTracker, house.houseId, house.nickname, resetWatchdog]);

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
      currentStage === 'guide-closer'
    ) {
      flowTokenRef.current += 1;
      scoutInFlightRef.current = false;
      guidanceLockedUntilRef.current = 0;
      pendingGuideResetRef.current = false;
      clearScoutSceneMemory();
      clearOverlayAndTracker();
      setStage('scouting');
      setGuidanceHeading(INITIAL_GUIDE_HEADING);
      setGuidanceText(INITIAL_GUIDE_TEXT);
    } else if (currentStage === 'scouting') {
      if (scoutInFlightRef.current) {
        flowTokenRef.current += 1;
        scoutInFlightRef.current = false;
      }
      clearScoutSceneMemory();
    }
  }, [clearOverlayAndTracker, clearScoutSceneMemory, resetWatchdog]);

  // Manage live rear camera stream ONCE proximity is verified and the tab is foregrounded.
  // Releases on screen lock/background and cleanly restarts on unlock or track interruption.
  useEffect(() => {
    if (proximityStatus !== 'allowed') {
      ensureCameraHealthyRef.current = null;
      cameraRequestTokenRef.current += 1;
      intentionalCameraStopRef.current = true;
      if (videoRef.current?.srcObject) {
        stopMediaStream(videoRef.current.srcObject as MediaStream);
        videoRef.current.srcObject = null;
      }
      intentionalCameraStopRef.current = false;
      return;
    }

    let disposed = false;
    let startupTimer: number | undefined;
    let retryTimer: number | undefined;
    let muteGraceTimer: number | undefined;
    let cleanupTrackListeners: (() => void) | null = null;

    const clearTimers = () => {
      if (startupTimer !== undefined) {
        window.clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      if (muteGraceTimer !== undefined) {
        window.clearTimeout(muteGraceTimer);
        muteGraceTimer = undefined;
      }
    };

    const stopCameraStream = () => {
      clearTimers();
      cleanupTrackListeners?.();
      cleanupTrackListeners = null;

      const video = videoRef.current;
      intentionalCameraStopRef.current = true;
      if (video?.srcObject) {
        stopMediaStream(video.srcObject as MediaStream);
        video.srcObject = null;
      }
      intentionalCameraStopRef.current = false;
    };

    const startCameraStream = (reason: string, allowTransientRetry: boolean = true) => {
      if (disposed) return;
      if (!isCameraStartReady({ proximityStatus, visibilityState: document.visibilityState })) {
        if (document.visibilityState === 'hidden') {
          wasBackgroundedRef.current = true;
        }
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        const err = new Error('navigator.mediaDevices.getUserMedia is unavailable');
        logClientError('camera_api_missing', err);
        setCameraError(
          'We could not turn on your phone camera. Please open this page in Safari on iPhone or Chrome on Android.'
        );
        return;
      }

      const myToken = ++cameraRequestTokenRef.current;
      stopCameraStream();
      setCameraError(null);

      const startPromise = openRearCameraWithFallback()
        .then((stream) => {
          if (
            disposed ||
            myToken !== cameraRequestTokenRef.current ||
            !isCameraStartReady({ proximityStatus, visibilityState: document.visibilityState })
          ) {
            stopMediaStream(stream);
            if (document.visibilityState === 'hidden') {
              wasBackgroundedRef.current = true;
            }
            return;
          }

          cameraPermissionDeniedRef.current = false;
          consecutiveNullFramesRef.current = 0;

          const video = videoRef.current;
          if (video) {
            video.srcObject = stream;
            if (video.isConnected) {
              video.play().catch((playErr) => {
                const playName = playErr instanceof Error ? playErr.name : '';
                if (playName !== 'AbortError') {
                  logClientWarn('camera_video_play_rejected', 'video.play() rejected', {
                    reason,
                    message: playErr instanceof Error ? playErr.message : String(playErr),
                  });
                }
              });
            }
          }

          const tracks = stream.getVideoTracks();
          const trackCleanups: Array<() => void> = [];
          for (const track of tracks) {
            const onEnded = () => {
              if (disposed || myToken !== cameraRequestTokenRef.current) return;
              if (document.visibilityState === 'hidden') {
                wasBackgroundedRef.current = true;
                return;
              }
              if (cameraRestartLimiterRef.current.canRestart(Date.now())) {
                cameraRestartLimiterRef.current.recordRestart(Date.now());
                logClientWarn('camera_track_ended', 'Video track ended unexpectedly; restarting camera', {
                  reason,
                });
                startCameraStream('track_ended', true);
              }
            };

            const onMute = () => {
              if (disposed || myToken !== cameraRequestTokenRef.current) return;
              if (document.visibilityState === 'hidden') {
                wasBackgroundedRef.current = true;
                return;
              }
              if (muteGraceTimer !== undefined) {
                window.clearTimeout(muteGraceTimer);
              }
              muteGraceTimer = window.setTimeout(() => {
                muteGraceTimer = undefined;
                if (
                  disposed ||
                  myToken !== cameraRequestTokenRef.current ||
                  document.visibilityState === 'hidden'
                ) {
                  return;
                }
                const currentVideo = videoRef.current;
                const health = evaluateCameraStreamHealth(
                  currentVideo?.srcObject as MediaStream | null,
                  currentVideo
                );
                if (!health.hasUnmutedLiveTrack && cameraRestartLimiterRef.current.canRestart(Date.now())) {
                  cameraRestartLimiterRef.current.recordRestart(Date.now());
                  logClientWarn(
                    'camera_track_stayed_muted',
                    'Video track remained muted while active; restarting camera',
                    { reason: health.reason }
                  );
                  startCameraStream('track_muted', true);
                }
              }, 1200);
            };

            const onUnmute = () => {
              if (disposed || myToken !== cameraRequestTokenRef.current) return;
              if (muteGraceTimer !== undefined) {
                window.clearTimeout(muteGraceTimer);
                muteGraceTimer = undefined;
              }
              cameraRestartLimiterRef.current.reset();
              const currentVideo = videoRef.current;
              if (currentVideo?.paused && currentVideo.isConnected) {
                currentVideo.play().catch(() => {});
              }
            };

            track.addEventListener('ended', onEnded);
            track.addEventListener('mute', onMute);
            track.addEventListener('unmute', onUnmute);
            trackCleanups.push(() => {
              track.removeEventListener('ended', onEnded);
              track.removeEventListener('mute', onMute);
              track.removeEventListener('unmute', onUnmute);
            });
          }

          cleanupTrackListeners = () => {
            for (const fn of trackCleanups) fn();
          };

          startupTimer = window.setTimeout(() => {
            startupTimer = undefined;
            if (
              disposed ||
              myToken !== cameraRequestTokenRef.current ||
              document.visibilityState === 'hidden'
            ) {
              return;
            }
            const v = videoRef.current;
            const health = evaluateCameraStreamHealth(v?.srcObject as MediaStream | null, v);
            if (!health.videoReady) {
              logClientWarn(
                'camera_stream_stalled_startup',
                'Video stream attached but has 0 dimensions after 4s',
                { readyState: v?.readyState ?? -1, healthReason: health.reason }
              );
              if (health.isPaused && health.hasUnmutedLiveTrack && v) {
                v.play().catch(() => {});
              } else if (
                !health.hasUnmutedLiveTrack &&
                cameraRestartLimiterRef.current.canRestart(Date.now())
              ) {
                cameraRestartLimiterRef.current.recordRestart(Date.now());
                startCameraStream('startup_stalled', false);
              }
            }
          }, 4000);
        })
        .catch((err) => {
          if (disposed || myToken !== cameraRequestTokenRef.current) return;
          if (allowTransientRetry && isTransientCameraStartError(err)) {
            retryTimer = window.setTimeout(() => {
              retryTimer = undefined;
              if (
                !disposed &&
                myToken === cameraRequestTokenRef.current &&
                isCameraStartReady({ proximityStatus, visibilityState: document.visibilityState })
              ) {
                startCameraStream(`${reason}_transient_retry`, false);
              }
            }, 450);
            return;
          }

          if (isCameraPermissionError(err)) {
            cameraPermissionDeniedRef.current = true;
          }
          logClientError('camera_open_failed', err, { reason });
          setCameraError(
            'We could not turn on your phone camera. Please allow camera access in your phone settings and reload this page.'
          );
        })
        .finally(() => {
          if (cameraStartPromiseRef.current === startPromise) {
            cameraStartPromiseRef.current = null;
          }
        });

      cameraStartPromiseRef.current = startPromise;
    };

    const ensureCameraHealthy = (
      reason: string,
      options?: { forceRestart?: boolean; allowRetryAfterDenied?: boolean }
    ) => {
      if (disposed) return;
      if (!isCameraStartReady({ proximityStatus, visibilityState: document.visibilityState })) {
        return;
      }

      if (cameraPermissionDeniedRef.current) {
        if (!options?.allowRetryAfterDenied) return;
        cameraPermissionDeniedRef.current = false;
      }

      if (cameraStartPromiseRef.current && !options?.forceRestart) {
        return;
      }

      const video = videoRef.current;
      const health = evaluateCameraStreamHealth(video?.srcObject as MediaStream | null, video);
      if (!options?.forceRestart && health.healthy) {
        cameraRestartLimiterRef.current.reset();
        return;
      }

      if (!options?.forceRestart && health.hasUnmutedLiveTrack && health.isPaused && video) {
        video.play().catch(() => {
          if (!disposed && cameraRestartLimiterRef.current.canRestart(Date.now())) {
            cameraRestartLimiterRef.current.recordRestart(Date.now());
            startCameraStream(`${reason}_play_failed`, true);
          }
        });
        return;
      }

      if (options?.forceRestart || cameraRestartLimiterRef.current.canRestart(Date.now())) {
        if (!options?.forceRestart) {
          cameraRestartLimiterRef.current.recordRestart(Date.now());
        }
        startCameraStream(reason, true);
      }
    };

    ensureCameraHealthyRef.current = ensureCameraHealthy;

    const handlePageHidden = () => {
      if (wasBackgroundedRef.current) return;
      wasBackgroundedRef.current = true;
      burstBufferRef.current.clear();
      breadcrumbsRef.current.clear();
      lastGrayRef.current = null;
      lastTrackerGrayRef.current = null;
      if (
        stageRef.current === 'scouting' ||
        stageRef.current === 'guide-closer'
      ) {
        clearOverlayAndTracker();
        flowTokenRef.current += 1;
        scoutInFlightRef.current = false;
      }
      cameraRequestTokenRef.current += 1;
      stopCameraStream();
    };

    const handlePageVisible = (source: string) => {
      if (disposed) return;
      if (document.visibilityState === 'hidden') return;

      const wasBg = wasBackgroundedRef.current;
      wasBackgroundedRef.current = false;
      cameraRestartLimiterRef.current.reset();

      if (wasBg || stageRef.current === 'idle-resting') {
        wakeAndResetScanStateAfterSleep();
      }

      ensureCameraHealthy(source, {
        allowRetryAfterDenied: source === 'visibilitychange' || source === 'pageshow',
      });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handlePageHidden();
      } else if (document.visibilityState === 'visible') {
        handlePageVisible('visibilitychange');
      }
    };

    const onPageHide = () => {
      handlePageHidden();
    };

    const onPageShow = () => {
      handlePageVisible('pageshow');
    };

    const onResume = () => {
      handlePageVisible('resume');
    };

    const onWindowFocus = () => {
      if (wasBackgroundedRef.current) {
        handlePageVisible('focus');
        return;
      }
      const video = videoRef.current;
      const health = evaluateCameraStreamHealth(video?.srcObject as MediaStream | null, video);
      if (!health.healthy) {
        handlePageVisible('focus_unhealthy');
      }
    };

    const videoEl = videoRef.current;
    const onVideoPause = () => {
      if (
        disposed ||
        intentionalCameraStopRef.current ||
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      if (videoEl?.srcObject) {
        ensureCameraHealthy('video_paused');
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('resume', onResume);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onWindowFocus);
    videoEl?.addEventListener('pause', onVideoPause);

    startCameraStream('mount', true);

    return () => {
      disposed = true;
      ensureCameraHealthyRef.current = null;
      cameraRequestTokenRef.current += 1;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('resume', onResume);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onWindowFocus);
      videoEl?.removeEventListener('pause', onVideoPause);
      stopCameraStream();
    };
  }, [clearOverlayAndTracker, proximityStatus, wakeAndResetScanStateAfterSleep]);

  // Stage 3: Research while keeping the sharpest captured photo visible inside the viewfinder.
  const runResearchAndSave = useCallback(
    async (
      targetTitle: string,
      preliminarySummary: string,
      photos: Array<{ dataUrl: string; sharpness: number; isDetail?: boolean }>,
      matchedId: string | null,
      tokenOverride?: number
    ) => {
      const myToken = tokenOverride ?? ++flowTokenRef.current;
      clearOverlayAndTracker();
      const crispPhotos = filterSharpPhotoSet(photos.filter((p) => Boolean(p.dataUrl))).kept;
      const previewPhoto = crispPhotos[0]?.dataUrl || null;
      setFrozenPhotoUrl(previewPhoto);
      setStage('researching');
      setGuidanceHeading('Looking Up Historical Facts');
      setGuidanceText(
        `Checking history and maker records for ${targetTitle}. Keep holding relaxed — the details will open when ready.`
      );

      try {
        const research = await researchStoryWithGemini({
          photoDataUrls: crispPhotos.map((p) => p.dataUrl),
          workingTitle: targetTitle,
          preliminarySummary,
        });

        if (flowTokenRef.current !== myToken) return;

        const coords = await requestBrowserCoordinates();
        if (flowTokenRef.current !== myToken) return;

        const saved = await saveOrMergeHouseTreasure({
          user,
          house,
          coords,
          existingTreasures: treasures,
          matchedExistingTreasureId: matchedId,
          research,
          photos: crispPhotos,
        });

        if (flowTokenRef.current !== myToken) return;

        setFrozenPhotoUrl(null);
        onTreasuresUpdated(saved.updatedList);
        setSavedStory(saved.savedTreasure);
        setStage('story-card');
      } catch (err) {
        if (flowTokenRef.current !== myToken) return;
        logClientError('runResearchAndSave', err, {
          stage: 'researching',
          houseId: house.houseId,
          model: getActiveModelNames().stage3Historian,
          photoCount: crispPhotos.length,
        });
        recoverToScoutingOnError(
          'Could Not Finish Research',
          err,
          'We had trouble finishing the research. Please try again.'
        );
      }
    },
    [clearOverlayAndTracker, house, onTreasuresUpdated, recoverToScoutingOnError, treasures, user]
  );

  // Stage 2: Closer-Look Guidance & Deduplicator.
  const beginInspectionForCandidate = useCallback(
    async (
      candidate: ScoutCandidate,
      tokenOverride?: number,
      initialFrame?: {
        dataUrl: string;
        sharpness: number;
        capturedAtMs?: number;
        gray64?: Uint8Array;
        overlays?: OverlayBox[];
      }
    ) => {
      const myToken = tokenOverride ?? ++flowTokenRef.current;
      multiTrackerRef.current.clear();
      lastTrackerGrayRef.current = null;
      trackedCandidateRef.current = null;
      trackedCandidatesByIdRef.current.clear();
      setErrorBanner(null);
      setChosenCandidate(candidate);

      let firstUrl = initialFrame?.dataUrl || '';
      let firstSharpness = initialFrame?.sharpness ?? 0;
      let firstCapturedAtMs = initialFrame?.capturedAtMs ?? Date.now();
      let firstGray64: Uint8Array | null = initialFrame?.gray64 ?? null;

      if (!firstUrl) {
        const now = Date.now();
        const recentBuffered = burstBufferRef.current.getSharpest();
        const isFreshBuffer = Boolean(
          recentBuffered &&
            recentBuffered.dataUrl &&
            now - recentBuffered.capturedAtMs <= 3_000
        );
        const liveGray = sampleGray64FromVideo();
        const clean = captureCleanFrame();
        if (isFreshBuffer && recentBuffered && recentBuffered.sharpnessScore >= clean.sharpness) {
          firstUrl = recentBuffered.dataUrl;
          firstSharpness = recentBuffered.sharpnessScore;
          firstCapturedAtMs = recentBuffered.capturedAtMs;
          firstGray64 = recentBuffered.gray64 ?? liveGray;
        } else if (clean.dataUrl) {
          firstUrl = clean.dataUrl;
          firstSharpness = clean.sharpness;
          firstCapturedAtMs = now;
          firstGray64 = liveGray;
        } else if (candidate.cropDataUrl) {
          firstUrl = candidate.cropDataUrl;
          firstSharpness = 50;
          firstCapturedAtMs = now;
          firstGray64 = liveGray;
        }
      }

      const inspectOverlays = initialFrame?.overlays ?? [];
      liveOverlayBoxesRef.current = inspectOverlays;
      paintOverlayCanvas(inspectOverlays, false);

      setFrozenPhotoUrl(firstUrl || null);
      setStage('inspecting');
      setGuidanceHeading('Looking Closely at This Item');
      setGuidanceText(`Checking details on the ${candidate.label}...`);

      const initialPhotos = firstUrl
        ? [{ dataUrl: firstUrl, sharpness: firstSharpness, isDetail: false }]
        : [];
      capturedPhotosRef.current = initialPhotos;

      try {
        const guidance = await inspectCloserWithGemini(firstUrl, candidate.label, treasures);
        if (flowTokenRef.current !== myToken) return;

        setCloserGuidance(guidance);

        if (guidance.needsCloserLook && guidance.targetBox2d) {
          setFrozenPhotoUrl(null);
          guidingCloserStartedAtRef.current = Date.now();
          closerBaselineCapturedRef.current = false;
          closerBaselineHashRef.current = '';
          closerBaselineEmbeddingRef.current = null;
          guidanceLockedUntilRef.current = Date.now() + MIN_GUIDANCE_DWELL_MS;
          burstBufferRef.current.clear();

          const liveGray = sampleGray64FromVideo();
          const targetItem = {
            id: 'closer_target',
            label: guidance.workingTitle,
            color: '#1B4D89',
            box: guidance.targetBox2d,
            isPrimary: true,
          };

          if (firstGray64) {
            const crumbs = breadcrumbsRef.current.getSince(firstCapturedAtMs);
            if (liveGray) {
              crumbs.push(liveGray);
            }
            const caughtUp = multiTrackerRef.current.startAndCatchUp(
              firstGray64,
              [targetItem],
              crumbs
            );
            if (!caughtUp.lostAll && caughtUp.boxes.length > 0) {
              const liveBox: OverlayBox = {
                box: caughtUp.boxes[0].box,
                label: guidance.workingTitle,
                color: '#1B4D89',
              };
              lastTrackerGrayRef.current = liveGray;
              liveOverlayBoxesRef.current = [liveBox];
              paintOverlayCanvas([liveBox], true);
            } else {
              clearOverlayAndTracker();
            }
          } else if (liveGray) {
            const overlay: OverlayBox = {
              box: guidance.targetBox2d,
              label: guidance.workingTitle,
              color: '#1B4D89',
            };
            multiTrackerRef.current.startAll(liveGray, [targetItem]);
            lastTrackerGrayRef.current = liveGray;
            liveOverlayBoxesRef.current = [overlay];
            paintOverlayCanvas([overlay], true);
          } else {
            clearOverlayAndTracker();
          }

          setStage('guiding-closer');
          setGuidanceHeading('Look a Little Closer');
          setGuidanceText(guidance.guidanceText);
        } else {
          await runResearchAndSave(
            guidance.workingTitle,
            guidance.preliminarySummary,
            initialPhotos,
            guidance.matchedExistingTreasureId,
            myToken
          );
        }
      } catch (err) {
        if (flowTokenRef.current !== myToken) return;
        logClientError('beginInspectionForCandidate', err, {
          stage: 'inspecting',
          houseId: house.houseId,
          model: getActiveModelNames().stage2Coach,
        });
        recoverToScoutingOnError(
          'Could Not Look Closer',
          err,
          'Could not look closer right now. Please keep the phone steady and try again.'
        );
      }
    },
    [
      captureCleanFrame,
      clearOverlayAndTracker,
      house.houseId,
      paintOverlayCanvas,
      recoverToScoutingOnError,
      runResearchAndSave,
      sampleGray64FromVideo,
      treasures,
    ]
  );

  // Stage 1: Room Scout (no filler "Checking This View..." overwrite).
  const runScoutPass = useCallback(
    async (
      frameUrl: string,
      frameSharpness: number,
      frameCapturedAtMs: number,
      cropSnapshot: HTMLCanvasElement | null,
      refGray64: Uint8Array
    ) => {
      const myToken = ++flowTokenRef.current;
      scoutInFlightRef.current = true;
      resetWatchdog();
      setErrorBanner(null);

      try {
        const result = await scoutRoomWithGemini(frameUrl, treasures);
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
          if (cropSnapshot) {
            try {
              cropDataUrl = cropNormalizedBoxToDataUrl(cropSnapshot, item.box2d, 0.14);
            } catch {
              cropDataUrl = '';
            }
          }
          return { ...item, cropDataUrl };
        });

        setScoutCandidates(withCrops);

        const decision = classifyCandidateSelection(withCrops);
        if (decision.mode === 'auto-lock' && decision.primary) {
          const lockOverlay: OverlayBox = {
            box: decision.primary.box2d,
            label: decision.primary.label,
            color: '#1E5638',
          };
          // Start Stage 2 immediately (0ms delay, non-abortable by slight hand sway) while keeping
          // the steady bounding box painted directly on the crisp scout snapshot during inspection.
          await beginInspectionForCandidate(decision.primary, myToken, {
            dataUrl: frameUrl,
            sharpness: frameSharpness,
            capturedAtMs: frameCapturedAtMs,
            gray64: refGray64,
            overlays: [lockOverlay],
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
          const ordered = [
            decision.primary,
            ...withCrops.filter((c) => c.id !== primaryId),
          ];
          const liveGray = sampleGray64FromVideo();
          const crumbs = breadcrumbsRef.current.getSince(frameCapturedAtMs);
          if (liveGray) {
            crumbs.push(liveGray);
          }

          const caughtUp = multiTrackerRef.current.startAndCatchUp(
            refGray64,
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
            // Camera panned away while Stage 1 was in flight; skip painting a stale box
            // and clear scene dedupe so the new view scouts right away.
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
          }));
          lastTrackerGrayRef.current = liveGray;
          liveOverlayBoxesRef.current = overlays;
          paintOverlayCanvas(overlays, true);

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
          stage,
          houseId: house.houseId,
          model: getActiveModelNames().stage1Scout,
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
      beginInspectionForCandidate,
      clearOverlayAndTracker,
      clearScoutSceneMemory,
      house.houseId,
      paintOverlayCanvas,
      recoverToScoutingOnError,
      resetWatchdog,
      sampleGray64FromVideo,
      stage,
      treasures,
    ]
  );

  // Real-time 140ms on-device 2D box tracker loop during guide-closer / guiding-closer.
  // Keeps all spotted boxes stuck to targets as you move and clears immediately if you turn away.
  useEffect(() => {
    if (stage !== 'guide-closer' && stage !== 'guiding-closer') {
      return;
    }

    const handleGuideTrackLost = () => {
      clearOverlayAndTracker();
      if (stage === 'guide-closer') {
        clearScoutSceneMemory();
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
      const gray64 = sampleGray64FromVideo();
      if (!gray64) return;

      const trackerDelta = lastTrackerGrayRef.current
        ? computeFrameDelta(lastTrackerGrayRef.current, gray64)
        : 0;
      lastTrackerGrayRef.current = gray64;

      if (trackerDelta >= TRACKER_WHIP_PAN_DELTA) {
        handleGuideTrackLost();
        return;
      }

      if (!multiTrackerRef.current.isActive) {
        return;
      }

      const trackResult = multiTrackerRef.current.updateAll(gray64);
      if (trackResult.lostAll || trackResult.boxes.length === 0) {
        handleGuideTrackLost();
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
      } else if (primaryIdx === -1 && stage === 'guide-closer') {
        // Original primary left the frame; promote the largest remaining tracked item.
        orderedTracked.sort((a, b) => getBoxAreaRatio(b.box) - getBoxAreaRatio(a.box));
        const promoted = trackedCandidatesByIdRef.current.get(orderedTracked[0].id);
        if (promoted) {
          trackedCandidateRef.current = promoted;
        }
      }

      const nextOverlays: OverlayBox[] = orderedTracked.map((entry) => ({
        box: entry.box,
        label: entry.label,
        color: stage === 'guiding-closer' ? '#1B4D89' : entry.color,
      }));
      const showArrow = stage === 'guide-closer' || stage === 'guiding-closer';
      liveOverlayBoxesRef.current = nextOverlays;
      paintOverlayCanvas(nextOverlays, showArrow);

      // Local auto-lock when the user walks closer until the primary tracked item fills >= 28% of the frame.
      const primaryTracked = orderedTracked[0];
      if (
        stage === 'guide-closer' &&
        trackedCandidateRef.current &&
        primaryTracked &&
        primaryTracked.confidence >= 0.58 &&
        getBoxAreaRatio(primaryTracked.box) >= 0.28 &&
        Date.now() - guideCloserStartedAtRef.current >= MIN_GUIDE_BOX_LOCK_MS
      ) {
        const target = trackedCandidateRef.current;
        const now = Date.now();
        const buffered = burstBufferRef.current.getSharpest();
        const clean = captureCleanFrame();
        const useBuffered = Boolean(
          buffered &&
            buffered.dataUrl &&
            now - buffered.capturedAtMs <= 1_500 &&
            buffered.sharpnessScore >= clean.sharpness
        );
        const chosenUrl = useBuffered ? buffered!.dataUrl : clean.dataUrl;
        const chosenSharpness = useBuffered ? buffered!.sharpnessScore : clean.sharpness;
        const chosenAt = useBuffered ? buffered!.capturedAtMs : now;
        const chosenGray = useBuffered ? buffered!.gray64 ?? gray64 : gray64;
        const lockOverlay: OverlayBox = {
          box: primaryTracked.box,
          label: target.label,
          color: '#1E5638',
        };
        void beginInspectionForCandidate(
          target,
          undefined,
          chosenUrl
            ? {
                dataUrl: chosenUrl,
                sharpness: chosenSharpness,
                capturedAtMs: chosenAt,
                gray64: chosenGray,
                overlays: [lockOverlay],
              }
            : undefined
        );
      }
    }, 140);

    return () => window.clearInterval(trackerTimer);
  }, [
    beginInspectionForCandidate,
    captureCleanFrame,
    clearOverlayAndTracker,
    clearScoutSceneMemory,
    paintOverlayCanvas,
    sampleGray64FromVideo,
    stage,
  ]);

  // Stage 0 sampling loop (450ms): detail gate, MediaPipe semantic dedupe, breadcrumb recording,
  // 5s close-up reading head start, 90s resting-phone sleep, and 15s stall watchdog.
  useEffect(() => {
    if (
      stage === 'outside-house-blocked' ||
      stage === 'crop-picker' ||
      stage === 'researching' ||
      stage === 'story-card'
    ) {
      return;
    }

    lastSampleTickAtRef.current = Date.now();
    consecutiveNullFramesRef.current = 0;

    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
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

      const gray64 = sampleGray64FromVideo();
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

      if (stage === 'inspecting') {
        lastGrayRef.current = gray64;
        return;
      }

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

      if (restStatus.isResting) {
        return;
      }

      const now = Date.now();
      if (pendingGuideResetRef.current && stage === 'scouting' && now >= guidanceLockedUntilRef.current) {
        pendingGuideResetRef.current = false;
        setGuidanceHeading(INITIAL_GUIDE_HEADING);
        setGuidanceText(INITIAL_GUIDE_TEXT);
      }

      // Hands-free Stage 2 closer-look capture with 5s read head-start and 8s minimum dwell.
      if (stage === 'guiding-closer' && closerGuidance) {
        const elapsed = now - guidingCloserStartedAtRef.current;

        // First 5 seconds: let the user read the instruction undisturbed.
        if (elapsed < CLOSER_READ_HEADSTART_MS) {
          return;
        }

        // Snapshot baseline view after the user has had 5 seconds to read.
        if (!closerBaselineCapturedRef.current) {
          const baseCanvas = captureViewportCanvas(256);
          if (baseCanvas) {
            closerBaselineCapturedRef.current = true;
            closerBaselineHashRef.current = computeScenePerceptualHash(
              extractSmallGrayscale(baseCanvas)
            );
            closerBaselineEmbeddingRef.current =
              embedderRef.current?.embedCanvas(baseCanvas) ?? null;
            burstBufferRef.current.clear();
          }
          return;
        }

        if (delta < 22) {
          const clean = captureCleanFrame();
          if (clean.dataUrl && clean.sharpness >= MIN_CLOSEUP_SHARPNESS) {
            burstBufferRef.current.push({
              dataUrl: clean.dataUrl,
              sharpnessScore: clean.sharpness,
              capturedAtMs: now,
              smallGray: clean.smallGray,
              gray64,
            });
          }
        } else if (delta >= 28) {
          burstBufferRef.current.clear();
        }

        if (elapsed >= MIN_GUIDANCE_DWELL_MS && burstBufferRef.current.size >= 2) {
          const best = burstBufferRef.current.getSharpest();
          if (best) {
            const hash = computeScenePerceptualHash(best.smallGray);
            const hashDist = sceneHashDistance(hash, closerBaselineHashRef.current);
            const currentCanvas = captureViewportCanvas(256);
            const currentEmb = currentCanvas
              ? embedderRef.current?.embedCanvas(currentCanvas) ?? null
              : null;
            const hasBothEmbeddings =
              Boolean(currentEmb) && Boolean(closerBaselineEmbeddingRef.current);
            const movedCloser = hasBothEmbeddings
              ? (embedderRef.current?.cosineSimilarity(
                  currentEmb,
                  closerBaselineEmbeddingRef.current
                ) ?? 1) < 0.92
              : hashDist >= 6;

            if (movedCloser) {
              const myToken = ++flowTokenRef.current;
              const nextPhotos = [
                ...capturedPhotosRef.current,
                { dataUrl: best.dataUrl, sharpness: best.sharpnessScore, isDetail: true },
              ];
              capturedPhotosRef.current = nextPhotos;
              burstBufferRef.current.clear();
              void runResearchAndSave(
                closerGuidance.workingTitle || chosenCandidate?.label || 'Family Heirloom',
                closerGuidance.preliminarySummary || '',
                nextPhotos,
                closerGuidance.matchedExistingTreasureId ?? null,
                myToken
              );
              return;
            }
          }
        }

        if (elapsed >= CLOSER_AUTO_RESEARCH_MS) {
          const myToken = ++flowTokenRef.current;
          burstBufferRef.current.clear();
          void runResearchAndSave(
            closerGuidance.workingTitle || chosenCandidate?.label || 'Family Heirloom',
            closerGuidance.preliminarySummary || '',
            capturedPhotosRef.current,
            closerGuidance.matchedExistingTreasureId ?? null,
            myToken
          );
        }
        return;
      }

      // Track stall watchdog telemetry while scouting.
      if (stage === 'scouting' && !scoutInFlightRef.current) {
        const wd = watchdogRef.current;
        wd.ticks += 1;
        wd.minDelta = Math.min(wd.minDelta, delta);
        wd.maxDelta = Math.max(wd.maxDelta, delta);
        wd.lastDelta = delta;

        if (now - wd.startedAt >= 15_000) {
          const video = videoRef.current;
          logClientWarn(
            'scout_stall_watchdog',
            '15s in scouting without triggering AI scout',
            {
              ticks: wd.ticks,
              minDelta: Number.isFinite(wd.minDelta) ? Math.round(wd.minDelta * 10) / 10 : -1,
              maxDelta: Math.round(wd.maxDelta * 10) / 10,
              lastDelta: Math.round(wd.lastDelta * 10) / 10,
              bufferSize: burstBufferRef.current.size,
              readyState: video?.readyState ?? -1,
              videoSize: `${video?.videoWidth ?? 0}x${video?.videoHeight ?? 0}`,
            }
          );
          resetWatchdog();
        }
      }

      // Relaxed handheld steadiness gate: buffer sharp frames during normal hand sway;
      // clear only during active panning.
      if (delta < 22) {
        const clean = captureCleanFrame();
        if (clean.dataUrl && clean.sharpness >= MIN_SCOUT_SHARPNESS) {
          burstBufferRef.current.push({
            dataUrl: clean.dataUrl,
            sharpnessScore: clean.sharpness,
            capturedAtMs: now,
            smallGray: clean.smallGray,
            gray64,
          });
        }
      } else if (delta >= 28) {
        burstBufferRef.current.clear();
      }

      if (
        !scoutInFlightRef.current &&
        burstBufferRef.current.size >= 2 &&
        now - lastScoutAtRef.current > SCOUT_COOLDOWN_MS &&
        (stage !== 'guide-closer' || now - guideCloserStartedAtRef.current >= 1_800)
      ) {
        const best = burstBufferRef.current.getSharpest();
        if (!best) return;

        // Filter blank walls / ceilings / low-detail frames locally at 0 tokens.
        const refGray = best.gray64 ?? gray64;
        const detailScore = computeVisualDetailScore(refGray, TRACKER_GRID_SIZE, TRACKER_GRID_SIZE);
        if (detailScore < MIN_VISUAL_DETAIL_SCORE || best.sharpnessScore < MIN_SCOUT_SHARPNESS) {
          burstBufferRef.current.clear();
          return;
        }

        const hash = computeScenePerceptualHash(best.smallGray);
        const embedCanvas = captureViewportCanvas(256);
        const embedding = embedCanvas
          ? embedderRef.current?.embedCanvas(embedCanvas) ?? null
          : null;

        const simThreshold = stage === 'guide-closer' ? 0.92 : 0.90;
        const hashThreshold = stage === 'guide-closer' ? 5 : 6;

        let isNewScene: boolean;
        if (embedding && lastScoutEmbeddingRef.current) {
          const sim =
            embedderRef.current?.cosineSimilarity(embedding, lastScoutEmbeddingRef.current) ?? 0;
          isNewScene = sim < simThreshold;
        } else {
          isNewScene = sceneHashDistance(hash, lastScoutHashRef.current) >= hashThreshold;
        }

        // Allow at most one calm retry if an initial scout returned 0 items while holding on a detailed object.
        const shouldRetryEmptyScout =
          stage === 'scouting' &&
          !isNewScene &&
          consecutiveEmptyScoutsRef.current === 1 &&
          (delta >= 0.35 || accelDelta >= 0.08) &&
          now - lastScoutAtRef.current >= EMPTY_SCOUT_RETRY_MS;

        if (isNewScene) {
          consecutiveEmptyScoutsRef.current = 0;
        }

        if (isNewScene || shouldRetryEmptyScout) {
          const cropSnapshot = captureViewportCanvas(960);
          lastScoutHashRef.current = hash;
          lastScoutEmbeddingRef.current = embedding;
          lastScoutAtRef.current = now;
          burstBufferRef.current.clear();
          void runScoutPass(
            best.dataUrl,
            best.sharpnessScore,
            best.capturedAtMs,
            cropSnapshot,
            refGray
          );
        }
      }
    }, 450);

    return () => window.clearInterval(timer);
  }, [
    captureCleanFrame,
    captureViewportCanvas,
    chosenCandidate?.label,
    clearOverlayAndTracker,
    clearScoutSceneMemory,
    closerGuidance,
    resetWatchdog,
    runResearchAndSave,
    runScoutPass,
    sampleGray64FromVideo,
    stage,
    wakeAndResetScanStateAfterSleep,
  ]);

  function resetToLookAgain() {
    flowTokenRef.current += 1;
    scoutInFlightRef.current = false;
    consecutiveEmptyScoutsRef.current = 0;
    capturedPhotosRef.current = [];
    closerBaselineCapturedRef.current = false;
    closerBaselineHashRef.current = '';
    closerBaselineEmbeddingRef.current = null;
    guidanceLockedUntilRef.current = 0;
    guideCloserStartedAtRef.current = 0;
    pendingGuideResetRef.current = false;
    breadcrumbsRef.current.clear();
    burstBufferRef.current.clear();
    clearScoutSceneMemory();
    clearOverlayAndTracker();
    setFrozenPhotoUrl(null);
    setSavedStory(null);
    setCloserGuidance(null);
    setChosenCandidate(null);
    setScoutCandidates([]);
    setErrorBanner(null);
    resetWatchdog();
    setStage(
      proximityDistance !== null && proximityDistance > 150
        ? 'outside-house-blocked'
        : 'scouting'
    );
    setGuidanceHeading(INITIAL_GUIDE_HEADING);
    setGuidanceText(INITIAL_GUIDE_TEXT);
  }

  return (
    <>
      {/* Live viewfinder stays permanently mounted so <video>.srcObject is never dropped. */}
      <div className="camera-fullscreen-shell" hidden={isSheetStage}>
        <h1 className="visually-hidden">Look Around for Treasures</h1>

        {errorBanner && (
          <div
            role="alert"
            className="status-banner status-error"
            style={{ margin: 'max(0.6rem, env(safe-area-inset-top, 0px)) 0.75rem 0' }}
          >
            {errorBanner}
          </div>
        )}

        {cameraError && (
          <div
            role="alert"
            className="status-banner status-warn"
            style={{ margin: 'max(0.6rem, env(safe-area-inset-top, 0px)) 0.75rem 0' }}
          >
            {cameraError}
          </div>
        )}

        <div className="camera-viewport">
          <video
            ref={videoRef}
            className="camera-video"
            playsInline
            muted
            autoPlay
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (v.paused) {
                v.play().catch(() => {});
              }
              if (liveOverlayBoxesRef.current.length > 0) {
                const showArrow =
                  stageRef.current === 'guide-closer' || stageRef.current === 'guiding-closer';
                paintOverlayCanvas(liveOverlayBoxesRef.current, showArrow);
              }
            }}
          />
          {frozenPhotoUrl && (stage === 'inspecting' || stage === 'researching') && (
            <img className="camera-frozen-photo" src={frozenPhotoUrl} alt="" />
          )}
          <canvas
            ref={canvasRef}
            className="camera-overlay-canvas"
            width={960}
            height={720}
            aria-hidden="true"
          />
        </div>

        <div className="camera-guidance-panel">
          <div role="status" aria-live="polite">
            <p className="camera-guidance-heading">{guidanceHeading}</p>
            <p className="camera-guidance-text">{guidanceText}</p>
          </div>
          <nav aria-label="Main choices" className="bottom-bar-actions">
            <button
              type="button"
              id="nav-leaderboard-btn"
              className="btn btn-secondary bottom-bar-btn"
              onClick={onViewLeaderboard}
            >
              Our Family&apos;s Treasure List
            </button>
            <button
              type="button"
              id="nav-invite-btn"
              className="btn btn-secondary bottom-bar-btn"
              onClick={onOpenInvite}
            >
              Invite Family
            </button>
          </nav>
        </div>
      </div>

      {isSheetStage && (
        <div className="hunt-padded-sheet stack-md">
          {errorBanner && (
            <div role="alert" className="status-banner status-error">
              {errorBanner}
            </div>
          )}

          {stage === 'story-card' && savedStory ? (
            <TreasureStoryCard
              treasure={savedStory}
              primaryBottomActionLabel="Look for Another Treasure"
              onPrimaryBottomAction={resetToLookAgain}
              secondaryBottomActionLabel="Our Family's Treasure List"
              onSecondaryBottomAction={onViewLeaderboard}
            />
          ) : stage === 'outside-house-blocked' ? (
            <>
              <section>
                <h1>You Are Outside the 150-Meter House Boundary</h1>
                <p>{guidanceText}</p>
                <p>
                  Reading your family&apos;s already-saved items still works from
                  anywhere—even after you drive home.
                </p>
              </section>
              <BottomActionBar
                actions={[
                  {
                    id: 'btn-outside-view-list',
                    label: "Read Our Family's Saved Treasure List",
                    variant: 'primary',
                    onClick: onViewLeaderboard,
                  },
                ]}
              />
            </>
          ) : stage === 'crop-picker' ? (
            <MultiItemCropPicker
              candidates={scoutCandidates}
              onSelectCandidate={(candidate) => void beginInspectionForCandidate(candidate)}
              onSkipAndKeepLooking={() => {
                flowTokenRef.current += 1;
                setScoutCandidates([]);
                clearScoutSceneMemory();
                guidanceLockedUntilRef.current = 0;
                clearOverlayAndTracker();
                resetWatchdog();
                setStage('scouting');
                setGuidanceHeading(INITIAL_GUIDE_HEADING);
                setGuidanceText('Point your camera at another spot in the room.');
              }}
            />
          ) : null}
        </div>
      )}
    </>
  );
}
