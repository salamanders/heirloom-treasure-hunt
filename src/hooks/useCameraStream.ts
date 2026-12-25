import { useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import {
  CameraRestartLimiter,
  evaluateCameraStreamHealth,
  isCameraPermissionError,
  openRearCameraWithFallback,
  stopMediaStream,
} from '../vision/cameraLifecycle';
import {
  isCameraStartReady,
  isTransientCameraStartError,
  type ProximityGateStatus,
} from '../vision/cameraStartup';
import { logClientError, logClientWarn } from '../services/clientLogger';

export type EnsureCameraHealthyFn = (
  reason: string,
  options?: { forceRestart?: boolean; allowRetryAfterDenied?: boolean }
) => void;

interface UseCameraStreamOptions {
  videoRef: RefObject<HTMLVideoElement | null>;
  ensureCameraHealthyRef: MutableRefObject<EnsureCameraHealthyFn | null>;
  proximityStatus: ProximityGateStatus;
  isActive: boolean;
  onPageHidden: () => void;
  onWakeFromBackground: () => void;
}

/**
 * Opens and maintains the rear camera stream once proximity is allowed and tab is visible.
 * Recovers automatically from track ended/mute, stalled startup, and screen lock/backgrounding.
 */
export function useCameraStream({
  videoRef,
  ensureCameraHealthyRef,
  proximityStatus,
  isActive,
  onPageHidden,
  onWakeFromBackground,
}: UseCameraStreamOptions): {
  cameraError: string | null;
} {
  const [cameraError, setCameraError] = useState<string | null>(null);

  const isActiveRef = useRef<boolean>(isActive);
  isActiveRef.current = isActive;
  const cameraRequestTokenRef = useRef<number>(0);
  const cameraStartPromiseRef = useRef<Promise<void> | null>(null);
  const cameraPermissionDeniedRef = useRef<boolean>(false);
  const intentionalCameraStopRef = useRef<boolean>(false);
  const wasBackgroundedRef = useRef<boolean>(false);
  const cameraRestartLimiterRef = useRef(new CameraRestartLimiter(3, 12_000));

  const callbacksRef = useRef({ onPageHidden, onWakeFromBackground });
  callbacksRef.current = { onPageHidden, onWakeFromBackground };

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

    const ensureCameraHealthy: EnsureCameraHealthyFn = (reason, options) => {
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
      callbacksRef.current.onPageHidden();
      cameraRequestTokenRef.current += 1;
      stopCameraStream();
    };

    const handlePageVisible = (source: string) => {
      if (disposed || document.visibilityState === 'hidden') return;
      const wasBg = wasBackgroundedRef.current;
      wasBackgroundedRef.current = false;
      cameraRestartLimiterRef.current.reset();

      if (wasBg) {
        callbacksRef.current.onWakeFromBackground();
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
  }, [ensureCameraHealthyRef, proximityStatus, videoRef]);

  useEffect(() => {
    if (!isActive || proximityStatus !== 'allowed') return;
    const video = videoRef.current;
    if (video?.paused && video.isConnected) {
      video.play().catch(() => {});
    }
  }, [isActive, proximityStatus, videoRef]);

  return { cameraError };
}
