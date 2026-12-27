import { useEffect, useRef, useState, type RefObject } from 'react';
import type { ProximityGateStatus } from './useHouseProximity';
import { logClientError } from '../services/clientLogger';
import { createActionableError, type ActionableError } from '../services/plainErrors';

interface UseCameraStreamOptions {
  videoRef: RefObject<HTMLVideoElement | null>;
  proximityStatus: ProximityGateStatus;
  isActive: boolean;
  onPageHidden: () => void;
  onWakeFromBackground: () => void;
}

function stopStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

/**
 * Opens the rear camera once proximity is allowed and stops/restarts it cleanly
 * on unmount or tab backgrounding (screen lock).
 */
export function useCameraStream({
  videoRef,
  proximityStatus,
  isActive,
  onPageHidden,
  onWakeFromBackground,
}: UseCameraStreamOptions): {
  cameraError: ActionableError | null;
} {
  const [cameraError, setCameraError] = useState<ActionableError | null>(null);
  const callbacksRef = useRef({ onPageHidden, onWakeFromBackground });
  callbacksRef.current = { onPageHidden, onWakeFromBackground };

  useEffect(() => {
    if (proximityStatus !== 'allowed') {
      if (videoRef.current?.srcObject) {
        stopStream(videoRef.current.srcObject as MediaStream);
        videoRef.current.srcObject = null;
      }
      return;
    }

    let disposed = false;
    let requestId = 0;

    const closeCurrentStream = () => {
      const video = videoRef.current;
      if (video?.srcObject) {
        stopStream(video.srcObject as MediaStream);
        video.srcObject = null;
      }
    };

    const openCamera = () => {
      if (disposed || document.visibilityState === 'hidden') {
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        const err = new Error('navigator.mediaDevices.getUserMedia is unavailable');
        logClientError('camera_api_missing', err);
        setCameraError(
          createActionableError(
            'We could not turn on your phone camera.',
            'Please open this page in Safari on iPhone or Chrome on Android.',
            'camera/unavailable-api'
          )
        );
        return;
      }

      const myId = ++requestId;
      closeCurrentStream();
      setCameraError(null);

      navigator.mediaDevices
        .getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        })
        .then((stream) => {
          if (disposed || myId !== requestId || document.visibilityState === 'hidden') {
            stopStream(stream);
            return;
          }
          const video = videoRef.current;
          if (video) {
            video.srcObject = stream;
            if (video.isConnected) {
              video.play().catch(() => {});
            }
          }
        })
        .catch((err) => {
          if (disposed || myId !== requestId) return;
          logClientError('camera_open_failed', err);
          setCameraError(
            createActionableError(
              'We could not turn on your phone camera.',
              'Please allow camera access in your phone settings and reload this page.',
              'camera/open-failed'
            )
          );
        });
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        requestId += 1;
        closeCurrentStream();
        callbacksRef.current.onPageHidden();
      } else if (document.visibilityState === 'visible') {
        callbacksRef.current.onWakeFromBackground();
        openCamera();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    openCamera();

    return () => {
      disposed = true;
      requestId += 1;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      closeCurrentStream();
    };
  }, [proximityStatus, videoRef]);

  useEffect(() => {
    if (!isActive || proximityStatus !== 'allowed') return;
    const video = videoRef.current;
    if (video?.paused && video.isConnected) {
      video.play().catch(() => {});
    }
  }, [isActive, proximityStatus, videoRef]);

  return { cameraError };
}
