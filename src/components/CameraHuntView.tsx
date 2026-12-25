import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BoundingBox2D,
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
  computeCoverCropRect,
  computeFrameDelta,
  computeLaplacianSharpness,
  computePointerArrowEndpoints,
  computeScenePerceptualHash,
  cropNormalizedBoxWithSharpness,
  extractSmallGrayscale,
  getBoxAreaRatio,
  materializeFrameDataUrl,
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
  type TrackStartItem,
  computeVisualDetailScore,
} from '../vision/onDeviceVision';
import { scoutRoomWithGemini } from '../services/aiCascade';
import type { BackgroundResearchQueue } from '../services/backgroundResearch';
import {
  checkScanProximity,
  requestBrowserCoordinates,
} from '../services/houseService';
import { getActiveModelNames } from '../services/firebase';
import { logClientError, logClientWarn } from '../services/clientLogger';
import { toPlainEnglishError } from '../services/plainErrors';
import {
  isCameraStartReady,
  isTransientCameraStartError,
  type ProximityGateStatus,
} from '../vision/cameraStartup';
import { BottomActionBar } from './BottomActionBar';
import { MultiItemCropPicker } from './MultiItemCropPicker';

const MIN_GUIDANCE_DWELL_MS = 8_000;
const MIN_GUIDE_BOX_LOCK_MS = 750;
const MIN_LEAN_IN_AFTER_TAG_MS = 1_100;
const SCOUT_COOLDOWN_MS = 1_500;
const EMPTY_SCOUT_RETRY_MS = 6_000;
const SAMPLE_INTERVAL_MS = 360;
const TRACKER_GRID_SIZE = 64;
const TRACKER_WHIP_PAN_DELTA = 32;
const MIN_SCOUT_SHARPNESS = 20;
const MIN_CLOSEUP_SHARPNESS = 40;
const PROXIMITY_RECHECK_STALE_MS = 5 * 60 * 1000;
const INITIAL_GUIDE_HEADING = 'Looking Around the Room';
const INITIAL_GUIDE_TEXT =
  'Point your camera steadily at a wall, shelf, or piece of furniture to tag interesting old items while you explore.';

interface CameraHuntViewProps {
  user: UserProfile;
  house: HouseMembership;
  treasures: TreasureRecord[];
  researchQueue: BackgroundResearchQueue;
  latestCompletedFind: CompletedFindSummary | null;
  backgroundError: string | null;
  isActive?: boolean;
  onClearBackgroundError: () => void;
  onViewLeaderboard: () => void;
  onOpenInvite: () => void;
}

interface OverlayBox {
  box: BoundingBox2D;
  label: string;
  color: string;
  variant?: 'guide' | 'tagged' | 'detail';
}

interface ActiveTagSession {
  jobId: string | null;
  matchedSavedId: string | null;
  candidate: ScoutCandidate;
  taggedAtMs: number;
  baselineHash: string;
  baselineEmbedding: Float32Array | null;
  closeUpAdded: boolean;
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
    if (entry.variant === 'tagged') {
      // Steady, calm warm-green halo around tagged items (zero flashing or pulsing).
      ctx.strokeStyle = 'rgba(46, 158, 95, 0.38)';
      ctx.lineWidth = 22;
      drawRoundedRect(ctx, x, y, w, h, 16);
      ctx.stroke();
    }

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

    ctx.fillStyle = entry.variant === 'tagged' ? '#16442B' : '#231B15';
    drawRoundedRect(ctx, pillX, pillY, textWidth, 34, 8);
    ctx.fill();
    ctx.strokeStyle = '#FFFDF8';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = '#FFFDF8';
    ctx.textBaseline = 'middle';
    ctx.fillText(entry.label, pillX + 12, pillY + 17, textWidth - 24);
    ctx.restore();

    const shouldConsiderArrow =
      entry.variant === 'detail' || (showArrowToPrimary && idx === 0 && entry.variant !== 'tagged');
    if (shouldConsiderArrow) {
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
  researchQueue,
  latestCompletedFind,
  backgroundError,
  isActive = true,
  onClearBackgroundError,
  onViewLeaderboard,
  onOpenInvite,
}: CameraHuntViewProps) {
  const isActiveRef = useRef<boolean>(isActive);
  isActiveRef.current = isActive;
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const embedderRef = useRef<OnDeviceSceneEmbedder | null>(null);
  const multiTrackerRef = useRef(new MultiPatchTracker(TRACKER_GRID_SIZE));
  const breadcrumbsRef = useRef(new RollingGrayBreadcrumbBuffer(28));
  const burstBufferRef = useRef(new RollingSharpFrameBuffer(6));
  const restDetectorRef = useRef(new RestingPhoneDetector(90_000, 2.6));
  const scoreCanvas320Ref = useRef<HTMLCanvasElement | null>(null);
  const bestCanvas960Ref = useRef<HTMLCanvasElement | null>(null);
  const scoutCanvas512Ref = useRef<HTMLCanvasElement | null>(null);
  const inFlightCropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cleanCaptureCanvasRef = useRef<HTMLCanvasElement | null>(null);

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
  const lastProximityAllowedAtRef = useRef<number>(0);
  const recheckProximityRef = useRef<(() => void) | null>(null);

  const lastAccelMagRef = useRef<number | null>(null);
  const latestAccelDeltaRef = useRef<number>(0);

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
  const [proximityStatus, setProximityStatus] = useState<ProximityGateStatus>('checking');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const isSheetStage = stage === 'outside-house-blocked' || stage === 'crop-picker';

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
      guidanceLockedUntilRef.current = Date.now() + 4_500;
    }
  }, [latestCompletedFind]);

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
    if (activeTagRef.current?.jobId) {
      researchQueue.flushPendingJob(activeTagRef.current.jobId);
    }
    multiTrackerRef.current.clear();
    lastTrackerGrayRef.current = null;
    liveOverlayBoxesRef.current = [];
    trackedCandidateRef.current = null;
    trackedCandidatesByIdRef.current.clear();
    activeTagRef.current = null;
    paintOverlayCanvas([], false);
  }, [paintOverlayCanvas, researchQueue]);

  // Clear overlays whenever we leave the live-box stages.
  useEffect(() => {
    if (stage !== 'guide-closer' && stage !== 'tagged-live') {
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

  // Fast sharpness + perceptual-gray probe reusing ONE persistent 320px canvas.
  const sampleSharpness320 = useCallback((): {
    sharpness: number;
    smallGray: Uint8Array;
  } | null => {
    const visible = getVisibleVideoCrop();
    if (!visible) return null;
    const { video, crop, viewW, viewH } = visible;
    const scale = 320 / Math.max(viewW, viewH, 1);
    const w = Math.max(64, Math.round(viewW * scale));
    const h = Math.max(64, Math.round(viewH * scale));
    if (!scoreCanvas320Ref.current) {
      scoreCanvas320Ref.current = document.createElement('canvas');
    }
    const c = scoreCanvas320Ref.current;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
    let sharpness = 0;
    try {
      const imgData = ctx.getImageData(0, 0, w, h);
      sharpness = computeLaplacianSharpness(imgData.data, w, h);
    } catch {
      sharpness = 0;
    }
    return {
      sharpness,
      smallGray: extractSmallGrayscale(c),
    };
  }, [getVisibleVideoCrop]);

  // Draws the visible object-fit: cover crop onto the dedicated 960px best-frame canvas ONLY when a new sharpest candidate arrives.
  const drawBestFrame960 = useCallback((): HTMLCanvasElement | null => {
    const visible = getVisibleVideoCrop();
    if (!visible) return null;

    const { video, crop, viewW, viewH } = visible;
    const scale = 960 / Math.max(viewW, viewH, 1);
    const targetW = Math.max(200, Math.round(viewW * scale));
    const targetH = Math.max(200, Math.round(viewH * scale));
    if (!bestCanvas960Ref.current) {
      bestCanvas960Ref.current = document.createElement('canvas');
    }
    const c = bestCanvas960Ref.current;
    if (c.width !== targetW || c.height !== targetH) {
      c.width = targetW;
      c.height = targetH;
    }
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, targetW, targetH);
    return c;
  }, [getVisibleVideoCrop]);

  // Derives the compact 512px scout JPEG and a safe 960px crop snapshot from bestCanvas960Ref.
  const buildScoutFrameAndCropFromBest = useCallback((): {
    scoutFrameUrl: string;
    cropSnapshot: HTMLCanvasElement | null;
  } => {
    const bestCanvas = bestCanvas960Ref.current;
    if (!bestCanvas || bestCanvas.width === 0 || bestCanvas.height === 0) {
      return { scoutFrameUrl: '', cropSnapshot: null };
    }

    const scale = 512 / Math.max(bestCanvas.width, bestCanvas.height, 1);
    const sw = Math.max(160, Math.round(bestCanvas.width * scale));
    const sh = Math.max(160, Math.round(bestCanvas.height * scale));
    if (!scoutCanvas512Ref.current) {
      scoutCanvas512Ref.current = document.createElement('canvas');
    }
    const scoutCanvas = scoutCanvas512Ref.current;
    if (scoutCanvas.width !== sw || scoutCanvas.height !== sh) {
      scoutCanvas.width = sw;
      scoutCanvas.height = sh;
    }
    const scoutCtx = scoutCanvas.getContext('2d');
    const scoutFrameUrl = scoutCtx
      ? (() => {
          scoutCtx.drawImage(bestCanvas, 0, 0, sw, sh);
          return scoutCanvas.toDataURL('image/jpeg', 0.76);
        })()
      : '';

    if (!inFlightCropCanvasRef.current) {
      inFlightCropCanvasRef.current = document.createElement('canvas');
    }
    const cropCanvas = inFlightCropCanvasRef.current;
    if (cropCanvas.width !== bestCanvas.width || cropCanvas.height !== bestCanvas.height) {
      cropCanvas.width = bestCanvas.width;
      cropCanvas.height = bestCanvas.height;
    }
    const cropCtx = cropCanvas.getContext('2d');
    if (cropCtx) {
      cropCtx.drawImage(bestCanvas, 0, 0);
    }

    return { scoutFrameUrl, cropSnapshot: cropCtx ? cropCanvas : null };
  }, []);

  // Draws the visible object-fit: cover crop onto a new canvas without encoding or scoring.
  const captureViewportCanvas = useCallback(
    (maxDim: number = 960): HTMLCanvasElement | null => {
      const visible = getVisibleVideoCrop();
      if (!visible) return null;

      const { video, crop, viewW, viewH } = visible;
      const scale = maxDim / Math.max(viewW, viewH, 1);
      const tempCanvas = document.createElement('canvas');
      tempCanvas.width = Math.max(200, Math.round(viewW * scale));
      tempCanvas.height = Math.max(200, Math.round(viewH * scale));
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

  // Captures a crisp 960px JPEG onto an isolated canvas so it never clobbers bestCanvas960Ref.
  const captureCleanFrame = useCallback((): {
    dataUrl: string;
    sharpness: number;
    smallGray: Uint8Array;
  } => {
    const visible = getVisibleVideoCrop();
    const probe = sampleSharpness320();
    if (!visible || !probe) {
      return { dataUrl: '', sharpness: 0, smallGray: new Uint8Array(0) };
    }
    const { video, crop, viewW, viewH } = visible;
    const scale = 960 / Math.max(viewW, viewH, 1);
    const targetW = Math.max(200, Math.round(viewW * scale));
    const targetH = Math.max(200, Math.round(viewH * scale));
    if (!cleanCaptureCanvasRef.current) {
      cleanCaptureCanvasRef.current = document.createElement('canvas');
    }
    const c = cleanCaptureCanvasRef.current;
    if (c.width !== targetW || c.height !== targetH) {
      c.width = targetW;
      c.height = targetH;
    }
    const ctx = c.getContext('2d');
    if (!ctx) {
      return { dataUrl: '', sharpness: 0, smallGray: new Uint8Array(0) };
    }
    ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, targetW, targetH);
    return {
      dataUrl: c.toDataURL('image/jpeg', 0.84),
      sharpness: probe.sharpness,
      smallGray: probe.smallGray,
    };
  }, [getVisibleVideoCrop, sampleSharpness320]);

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

  // Check 150m house proximity before starting camera; auto-retry errors and outside-house status.
  useEffect(() => {
    let active = true;
    let retryTimer: number | undefined;
    let inFlight = false;
    let loggedErrorStreak = false;
    let lastStatus: ProximityGateStatus = 'checking';
    let permissionDenied = false;

    const clearRetry = () => {
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const scheduleRetry = (delayMs: number) => {
      clearRetry();
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined;
        if (active && document.visibilityState !== 'hidden') {
          void runCheck();
        }
      }, delayMs);
    };

    const runCheck = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      clearRetry();
      if (lastStatus === 'checking') {
        setProximityStatus('checking');
      }
      try {
        const coords = await requestBrowserCoordinates();
        const check = await checkScanProximity({ houseId: house.houseId }, coords);
        if (!active) return;
        loggedErrorStreak = false;
        permissionDenied = false;
        if (!check.allowed) {
          lastStatus = 'blocked';
          setProximityStatus('blocked');
          setErrorBanner(null);
          clearOverlayAndTracker();
          setStage('outside-house-blocked');
          setGuidanceHeading('Outside the Family House Area');
          setGuidanceText(
            `You are about ${check.distanceMeters} meters from ${house.nickname}. Scanning new items only works within 150 meters of the house, so nobody can peek at a neighbor's things.`
          );
          scheduleRetry(30_000);
        } else {
          lastStatus = 'allowed';
          lastProximityAllowedAtRef.current = Date.now();
          setProximityStatus('allowed');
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
        }
      } catch (err) {
        if (!active) return;
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        permissionDenied = code === 'geo/permission-denied';
        lastStatus = 'error';
        setProximityStatus('error');
        if (!loggedErrorStreak) {
          loggedErrorStreak = true;
          logClientError('scan_proximity_check', err, { houseId: house.houseId });
        }
        if (permissionDenied) {
          setGuidanceHeading('Location Access Needed');
          setGuidanceText(
            'Please turn on Location access for this page in your phone settings, then return here.'
          );
          setErrorBanner(
            'We need your phone location to make sure you are inside the family house. Please allow Location access and return here.'
          );
        } else {
          setGuidanceHeading('Checking Your Location');
          setGuidanceText(
            'Still checking where you are. Moving near a window can help indoors.'
          );
          setErrorBanner(
            'Still checking where you are. Moving near a window can help indoors.'
          );
          scheduleRetry(20_000);
        }
      } finally {
        inFlight = false;
      }
    };

    const handleRetryTrigger = () => {
      if (!active || document.visibilityState === 'hidden') return;
      if (lastStatus === 'error' || lastStatus === 'blocked') {
        void runCheck();
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        handleRetryTrigger();
      }
    };

    recheckProximityRef.current = () => {
      void runCheck();
    };

    window.addEventListener('focus', handleRetryTrigger);
    window.addEventListener('online', handleRetryTrigger);
    document.addEventListener('visibilitychange', onVisibility);

    void runCheck();
    return () => {
      active = false;
      recheckProximityRef.current = null;
      clearRetry();
      window.removeEventListener('focus', handleRetryTrigger);
      window.removeEventListener('online', handleRetryTrigger);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [clearOverlayAndTracker, house.houseId, house.nickname, resetWatchdog]);

  // Pause overlays and flush pending jobs while kept alive behind the leaderboard; re-check stale proximity on return.
  useEffect(() => {
    if (!isActive) {
      clearOverlayAndTracker();
      burstBufferRef.current.clear();
      return;
    }
    if (
      lastProximityAllowedAtRef.current > 0 &&
      Date.now() - lastProximityAllowedAtRef.current > PROXIMITY_RECHECK_STALE_MS
    ) {
      recheckProximityRef.current?.();
    }
    const video = videoRef.current;
    if (video?.paused && video.isConnected && proximityStatus === 'allowed') {
      video.play().catch(() => {});
    }
  }, [clearOverlayAndTracker, isActive, proximityStatus]);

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
    } else if (currentStage === 'scouting') {
      if (scoutInFlightRef.current) {
        flowTokenRef.current += 1;
        scoutInFlightRef.current = false;
        scoutStartedAtRef.current = 0;
      }
      clearScoutSceneMemory();
    }
  }, [clearOverlayAndTracker, clearScoutSceneMemory, resetWatchdog]);

  // Manage live rear camera stream ONCE proximity is verified and the tab is foregrounded.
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
        stageRef.current === 'guide-closer' ||
        stageRef.current === 'tagged-live'
      ) {
        clearOverlayAndTracker();
        flowTokenRef.current += 1;
        scoutInFlightRef.current = false;
        scoutStartedAtRef.current = 0;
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

    const onPageHide = () => handlePageHidden();
    const onPageShow = () => handlePageVisible('pageshow');
    const onResume = () => handlePageVisible('resume');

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
        !isActiveRef.current ||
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

  /**
   * Non-blocking live tag + background research launcher.
   * Draws a steady glowing green bounding box around the item, starts Stage 3 deep research
   * immediately in the background, and displays any fast close-up hint while keeping the camera live.
   */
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
      onClearBackgroundError();

      const now = Date.now();
      let photoUrl = frame?.dataUrl || '';
      let photoSharpness = frame?.sharpness ?? 0;
      let photoCapturedAtMs = frame?.capturedAtMs ?? now;
      let smallGray = frame?.smallGray;
      let refGray64 = frame?.gray64 ?? null;

      if (!photoUrl) {
        const recentBuffered = burstBufferRef.current.getSharpest();
        const isFresh = Boolean(
          recentBuffered &&
            now - recentBuffered.capturedAtMs <= 2_500
        );
        const bufferedDataUrl =
          isFresh && recentBuffered ? materializeFrameDataUrl(recentBuffered) : '';
        const liveGray = sampleGray64FromVideo();
        const clean = captureCleanFrame();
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
          photoSharpness = 50;
          photoCapturedAtMs = now;
          refGray64 = liveGray;
        }
      }

      const baselineCanvas = captureViewportCanvas(256);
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
      const isAlreadyInFlight = researchQueue.isInFlightJobId(matchedId);
      const existingSaved = matchedId ? treasures.find((t) => t.id === matchedId) ?? null : null;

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
            researchQueue.flushPendingJob(activeTagRef.current.jobId);
          }
          jobId = researchQueue.enqueue({
            user,
            house,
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
          researchQueue.flushPendingJob(activeTagRef.current.jobId);
        }
        jobId = researchQueue.enqueue({
          user,
          house,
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

      // Anchor live glowing bounding box (+ optional detail target box) and catch up to current live frame.
      const liveGray = sampleGray64FromVideo();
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
        if (liveGray) {
          crumbs.push(liveGray);
        }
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
      paintOverlayCanvas(overlays, false);
      guidanceLockedUntilRef.current = now + MIN_GUIDANCE_DWELL_MS;
      pendingGuideResetRef.current = false;
      setStage('tagged-live');
      setGuidanceHeading(heading);
      setGuidanceText(text);
    },
    [
      captureCleanFrame,
      captureViewportCanvas,
      house,
      onClearBackgroundError,
      paintOverlayCanvas,
      researchQueue,
      sampleGray64FromVideo,
      treasures,
      user,
    ]
  );

  // Unified ~1.2–1.5s Live Scout + Close-Up Coach pass (compact 512px upload + crisp 960px local photo).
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
          treasures,
          researchQueue.getInFlightCatalog()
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
              const cropped = cropNormalizedBoxWithSharpness(
                params.cropSnapshot,
                item.box2d,
                0.14
              );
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
          const ordered = [
            decision.primary,
            ...withCrops.filter((c) => c.id !== primaryId),
          ];
          const liveGray = sampleGray64FromVideo();
          const crumbs = breadcrumbsRef.current.getSince(params.frameCapturedAtMs);
          if (liveGray) {
            crumbs.push(liveGray);
          }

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
      house.houseId,
      paintOverlayCanvas,
      recoverToScoutingOnError,
      researchQueue,
      resetWatchdog,
      sampleGray64FromVideo,
      stage,
      tagCandidateAndKeepHunting,
      treasures,
    ]
  );

  // Real-time 140ms on-device 2D box tracker loop during guide-closer and tagged-live.
  // Keeps glowing tagged boxes and distant guide boxes stuck to targets and clears when turning away.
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
      const gray64 = sampleGray64FromVideo();
      if (!gray64) return;

      const trackerDelta = lastTrackerGrayRef.current
        ? computeFrameDelta(lastTrackerGrayRef.current, gray64)
        : 0;
      lastTrackerGrayRef.current = gray64;

      if (trackerDelta >= TRACKER_WHIP_PAN_DELTA) {
        handleLiveTrackLost();
        return;
      }

      if (!multiTrackerRef.current.isActive) {
        return;
      }

      const trackResult = multiTrackerRef.current.updateAll(gray64);
      if (trackResult.lostAll || trackResult.boxes.length === 0) {
        handleLiveTrackLost();
        return;
      }

      if (stage === 'tagged-live') {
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
        paintOverlayCanvas(nextOverlays, false);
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
        if (promoted) {
          trackedCandidateRef.current = promoted;
        }
      }

      const nextOverlays: OverlayBox[] = orderedTracked.map((entry) => ({
        box: entry.box,
        label: entry.label,
        color: entry.color,
        variant: 'guide',
      }));
      liveOverlayBoxesRef.current = nextOverlays;
      paintOverlayCanvas(nextOverlays, true);

      // Instant local tag + background research as soon as the user walks closer to >= 28% frame area.
      const primaryTracked = orderedTracked[0];
      if (
        trackedCandidateRef.current &&
        primaryTracked &&
        primaryTracked.confidence >= 0.58 &&
        getBoxAreaRatio(primaryTracked.box) >= 0.28 &&
        Date.now() - guideCloserStartedAtRef.current >= MIN_GUIDE_BOX_LOCK_MS
      ) {
        const target: ScoutCandidate = {
          ...trackedCandidateRef.current,
          box2d: primaryTracked.box,
        };
        tagCandidateAndKeepHunting(target);
      }
    }, 140);

    return () => window.clearInterval(trackerTimer);
  }, [
    clearOverlayAndTracker,
    clearScoutSceneMemory,
    isActive,
    paintOverlayCanvas,
    sampleGray64FromVideo,
    stage,
    tagCandidateAndKeepHunting,
  ]);

  // Stage 0 sampling loop (360ms): detail gate, MediaPipe semantic dedupe, breadcrumb recording,
  // automatic lean-in close-up attachment during tagged-live, 90s resting-phone sleep, and watchdog.
  useEffect(() => {
    if (!isActive || stage === 'outside-house-blocked' || stage === 'crop-picker') {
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

      // Non-blocking lean-in close-up capture while an item is tagged on the live camera.
      if (stage === 'tagged-live' && activeTagRef.current) {
        const tag = activeTagRef.current;
        const elapsed = now - tag.taggedAtMs;

        if (!tag.closeUpAdded && elapsed >= MIN_LEAN_IN_AFTER_TAG_MS) {
          if (delta < 20) {
            const probe = sampleSharpness320();
            if (probe && probe.sharpness >= MIN_CLOSEUP_SHARPNESS) {
              const prevBest = burstBufferRef.current.getSharpest()?.sharpnessScore ?? -1;
              if (probe.sharpness >= prevBest) {
                drawBestFrame960();
              }
              burstBufferRef.current.push({
                getDataUrl: () =>
                  bestCanvas960Ref.current
                    ? bestCanvas960Ref.current.toDataURL('image/jpeg', 0.84)
                    : '',
                sharpnessScore: probe.sharpness,
                capturedAtMs: now,
                smallGray: probe.smallGray,
                gray64,
              });
            }
          } else if (delta >= 28) {
            burstBufferRef.current.clear();
          }

          if (burstBufferRef.current.size >= 2) {
            const best = burstBufferRef.current.getSharpest();
            if (best) {
              const hash = computeScenePerceptualHash(best.smallGray);
              const hashDist = sceneHashDistance(hash, tag.baselineHash);
              const currentCanvas = captureViewportCanvas(256);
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
                  researchQueue.attachCloseUpPhoto(tag.jobId, detailPhoto);
                } else if (tag.matchedSavedId) {
                  tag.jobId = researchQueue.enqueue({
                    user,
                    house,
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

                // Update box pill immediately and drop any secondary detail pointer box.
                const updatedOverlays = liveOverlayBoxesRef.current
                  .filter((b) => b.variant !== 'detail')
                  .map((b) => ({
                    ...b,
                    label: `${tag.candidate.label} — Close-Up Added`,
                  }));
                liveOverlayBoxesRef.current = updatedOverlays;
                paintOverlayCanvas(updatedOverlays, false);

                guidanceLockedUntilRef.current = now + MIN_GUIDANCE_DWELL_MS;
                setGuidanceHeading(`Close-Up Added: ${tag.candidate.label}`);
                setGuidanceText(
                  'Got that closer detail picture. Point your camera at the next item whenever you are ready.'
                );
              }
            }
          }
        }

        // If the user slides smoothly onto a distinctly different scene after close-up (or after 4s without leaning in),
        // release the tag back to live scouting so adjacent items on the same shelf get spotted seamlessly.
        if (
          delta < 20 &&
          ((tag.closeUpAdded && now - tag.taggedAtMs >= 2_500) ||
            (!tag.candidate.needsCloserLook && now - tag.taggedAtMs >= 3_200) ||
            now - tag.taggedAtMs >= 9_000)
        ) {
          const checkCanvas = captureViewportCanvas(256);
          const checkEmb = checkCanvas
            ? embedderRef.current?.embedCanvas(checkCanvas) ?? null
            : null;
          const checkHash = checkCanvas
            ? computeScenePerceptualHash(extractSmallGrayscale(checkCanvas))
            : '';
          const pannedToDifferentObject =
            checkEmb && tag.baselineEmbedding
              ? (embedderRef.current?.cosineSimilarity(checkEmb, tag.baselineEmbedding) ?? 1) < 0.80
              : Boolean(checkHash && tag.baselineHash && sceneHashDistance(checkHash, tag.baselineHash) >= 12);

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
          stage,
        });
        flowTokenRef.current += 1;
        scoutInFlightRef.current = false;
        scoutStartedAtRef.current = 0;
        clearScoutSceneMemory();
        resetWatchdog();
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
          if (!video || video.readyState < 2 || video.videoWidth === 0) {
            ensureCameraHealthyRef.current?.('watchdog_video_not_ready');
          }
          resetWatchdog();
        }
      }

      // Relaxed handheld steadiness gate: score on 320px and draw bestCanvas960Ref only on sharpness improvements.
      if (delta < 22) {
        const probe = sampleSharpness320();
        if (probe && probe.sharpness >= MIN_SCOUT_SHARPNESS) {
          const prevBest = burstBufferRef.current.getSharpest()?.sharpnessScore ?? -1;
          if (probe.sharpness >= prevBest) {
            drawBestFrame960();
          }
          burstBufferRef.current.push({
            getDataUrl: () =>
              bestCanvas960Ref.current
                ? bestCanvas960Ref.current.toDataURL('image/jpeg', 0.84)
                : '',
            sharpnessScore: probe.sharpness,
            capturedAtMs: now,
            smallGray: probe.smallGray,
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
        (stage !== 'guide-closer' || now - guideCloserStartedAtRef.current >= 1_600)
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
          // Encode JPEG ONCE from bestCanvas960Ref and derive both 512px scout JPEG and 960px crop snapshot from it.
          const fullFrameUrl = materializeFrameDataUrl(best);
          if (!fullFrameUrl) return;
          const { scoutFrameUrl: derivedScout, cropSnapshot } = buildScoutFrameAndCropFromBest();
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
    buildScoutFrameAndCropFromBest,
    captureViewportCanvas,
    clearOverlayAndTracker,
    clearScoutSceneMemory,
    drawBestFrame960,
    house,
    isActive,
    paintOverlayCanvas,
    researchQueue,
    resetWatchdog,
    runScoutPass,
    sampleGray64FromVideo,
    sampleSharpness320,
    stage,
    user,
    wakeAndResetScanStateAfterSleep,
  ]);

  const activeError = errorBanner || backgroundError;

  return (
    <>
      {/* Live viewfinder stays permanently mounted so <video>.srcObject is never dropped. */}
      <div className="camera-fullscreen-shell" hidden={isSheetStage}>
        <h1 className="visually-hidden">Look Around for Treasures</h1>

        {activeError && (
          <div
            role="alert"
            className="status-banner status-error"
            style={{ margin: 'max(0.6rem, env(safe-area-inset-top, 0px)) 0.75rem 0' }}
          >
            {activeError}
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
                const showArrow = stageRef.current === 'guide-closer';
                paintOverlayCanvas(liveOverlayBoxesRef.current, showArrow);
              }
            }}
          />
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
          {activeError && (
            <div role="alert" className="status-banner status-error">
              {activeError}
            </div>
          )}

          {stage === 'outside-house-blocked' ? (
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
              onSelectCandidate={(candidate) => {
                tagCandidateAndKeepHunting(
                  candidate,
                  candidate.cropDataUrl
                    ? { dataUrl: candidate.cropDataUrl, sharpness: candidate.cropSharpness ?? 0 }
                    : undefined
                );
              }}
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
