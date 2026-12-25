import { logClientWarn } from '../services/clientLogger';

export interface VideoStreamTrackLike {
  readyState: string;
  enabled: boolean;
  muted?: boolean;
  stop: () => void;
}

export interface MediaStreamLike {
  getTracks: () => VideoStreamTrackLike[];
  getVideoTracks: () => VideoStreamTrackLike[];
}

export interface VideoElementHealthInput {
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  paused: boolean;
  ended: boolean;
}

export interface CameraStreamHealth {
  hasStream: boolean;
  hasLiveTrack: boolean;
  hasUnmutedLiveTrack: boolean;
  videoReady: boolean;
  isPaused: boolean;
  healthy: boolean;
  reason: string;
}

export const SLEEP_GAP_THRESHOLD_MS = 5_000;

export function isCameraPermissionError(err: unknown): boolean {
  const errName = err instanceof Error ? err.name : '';
  return errName === 'NotAllowedError' || errName === 'PermissionDeniedError';
}

export function stopMediaStream(stream: MediaStreamLike | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped track errors during cleanup.
    }
  }
}

export function evaluateCameraStreamHealth(
  stream: MediaStreamLike | null | undefined,
  video: VideoElementHealthInput | null | undefined
): CameraStreamHealth {
  if (!stream) {
    return {
      hasStream: false,
      hasLiveTrack: false,
      hasUnmutedLiveTrack: false,
      videoReady: false,
      isPaused: Boolean(video?.paused),
      healthy: false,
      reason: 'no_stream',
    };
  }

  const videoTracks = stream.getVideoTracks();
  const hasLiveTrack = videoTracks.some((t) => t.readyState === 'live' && t.enabled);
  const hasUnmutedLiveTrack = videoTracks.some(
    (t) => t.readyState === 'live' && t.enabled && !t.muted
  );

  if (!hasLiveTrack) {
    return {
      hasStream: true,
      hasLiveTrack: false,
      hasUnmutedLiveTrack: false,
      videoReady: false,
      isPaused: Boolean(video?.paused),
      healthy: false,
      reason: 'track_ended',
    };
  }

  if (!hasUnmutedLiveTrack) {
    return {
      hasStream: true,
      hasLiveTrack: true,
      hasUnmutedLiveTrack: false,
      videoReady: false,
      isPaused: Boolean(video?.paused),
      healthy: false,
      reason: 'track_muted',
    };
  }

  if (!video) {
    return {
      hasStream: true,
      hasLiveTrack: true,
      hasUnmutedLiveTrack: true,
      videoReady: false,
      isPaused: false,
      healthy: false,
      reason: 'no_video_element',
    };
  }

  if (video.ended) {
    return {
      hasStream: true,
      hasLiveTrack: true,
      hasUnmutedLiveTrack: true,
      videoReady: false,
      isPaused: video.paused,
      healthy: false,
      reason: 'video_ended',
    };
  }

  if (video.paused) {
    return {
      hasStream: true,
      hasLiveTrack: true,
      hasUnmutedLiveTrack: true,
      videoReady: false,
      isPaused: true,
      healthy: false,
      reason: 'video_paused',
    };
  }

  const videoReady = video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0;
  return {
    hasStream: true,
    hasLiveTrack: true,
    hasUnmutedLiveTrack: true,
    videoReady,
    isPaused: false,
    healthy: videoReady,
    reason: videoReady ? 'ok' : 'video_not_ready',
  };
}

export function didTimerJumpAcrossSleep(
  prevTickAtMs: number,
  nowMs: number,
  thresholdMs: number = SLEEP_GAP_THRESHOLD_MS
): boolean {
  if (prevTickAtMs <= 0) return false;
  return nowMs - prevTickAtMs >= thresholdMs;
}

/**
 * Prevents unbounded restart loops if the OS or hardware repeatedly ends the camera track.
 */
export class CameraRestartLimiter {
  private readonly maxRestarts: number;
  private readonly windowMs: number;
  private restartTimestamps: number[] = [];

  constructor(maxRestarts: number = 3, windowMs: number = 12_000) {
    this.maxRestarts = Math.max(1, maxRestarts);
    this.windowMs = Math.max(1_000, windowMs);
  }

  canRestart(nowMs: number): boolean {
    this.prune(nowMs);
    return this.restartTimestamps.length < this.maxRestarts;
  }

  recordRestart(nowMs: number): void {
    this.prune(nowMs);
    this.restartTimestamps.push(nowMs);
  }

  reset(): void {
    this.restartTimestamps = [];
  }

  private prune(nowMs: number): void {
    this.restartTimestamps = this.restartTimestamps.filter(
      (ts) => nowMs - ts < this.windowMs
    );
  }
}

export async function openRearCameraWithFallback(
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
): Promise<MediaStream> {
  const acquire =
    getUserMedia ??
    ((constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints));

  const attempts: Array<{ name: string; constraints: MediaStreamConstraints }> = [
    {
      name: 'ideal_hd_30fps',
      constraints: {
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      },
    },
    {
      name: 'environment_only',
      constraints: {
        video: { facingMode: 'environment' },
        audio: false,
      },
    },
    {
      name: 'generic_video',
      constraints: {
        video: true,
        audio: false,
      },
    },
  ];

  let lastError: unknown;
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i];
    try {
      return await acquire(attempt.constraints);
    } catch (err) {
      lastError = err;
      if (isCameraPermissionError(err)) {
        throw err;
      }
      if (i < attempts.length - 1) {
        const errName = err instanceof Error ? err.name : '';
        logClientWarn(
          'camera_constraint_fallback',
          `Camera attempt "${attempt.name}" failed (${errName || 'unknown'}); trying simpler constraints`,
          { nextAttempt: attempts[i + 1].name }
        );
      }
    }
  }
  throw lastError;
}
