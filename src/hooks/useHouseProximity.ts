import { useEffect, useRef, useState } from 'react';
import {
  checkScanProximity,
  requestBrowserCoordinates,
} from '../services/houseService';
import { logClientError } from '../services/clientLogger';
import type { ProximityGateStatus } from '../vision/cameraStartup';

const PROXIMITY_RECHECK_STALE_MS = 5 * 60 * 1000;
const ERROR_RETRY_MS = 20_000;
const OUTSIDE_RETRY_MS = 30_000;

interface UseHouseProximityOptions {
  houseId: string;
  houseNickname: string;
  isActive: boolean;
  onBlocked: (distanceMeters: number, maxRadiusMeters?: number) => void;
  onAllowed: () => void;
  onError: (heading: string, text: string, banner: string) => void;
}

/**
 * Verifies the phone is within 150m of the family house before starting the camera.
 * Auto-retries transient errors (20s), outside-house state (30s), permission recovery
 * on foreground/focus, and stale (>5m) sessions when returning from the treasure list.
 */
export function useHouseProximity({
  houseId,
  houseNickname,
  isActive,
  onBlocked,
  onAllowed,
  onError,
}: UseHouseProximityOptions): ProximityGateStatus {
  const [proximityStatus, setProximityStatus] = useState<ProximityGateStatus>('checking');
  const lastAllowedAtRef = useRef<number>(0);
  const recheckRef = useRef<(() => void) | null>(null);

  const callbacksRef = useRef({ onBlocked, onAllowed, onError, houseNickname });
  callbacksRef.current = { onBlocked, onAllowed, onError, houseNickname };

  useEffect(() => {
    let active = true;
    let retryTimer: number | undefined;
    let inFlight = false;
    let loggedErrorStreak = false;
    let lastStatus: ProximityGateStatus = 'checking';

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
        const check = await checkScanProximity({ houseId }, coords);
        if (!active) return;
        loggedErrorStreak = false;
        if (!check.allowed) {
          lastStatus = 'blocked';
          setProximityStatus('blocked');
          callbacksRef.current.onBlocked(check.distanceMeters, check.maxRadiusMeters);
          scheduleRetry(OUTSIDE_RETRY_MS);
        } else {
          lastStatus = 'allowed';
          lastAllowedAtRef.current = Date.now();
          setProximityStatus('allowed');
          callbacksRef.current.onAllowed();
        }
      } catch (err) {
        if (!active) return;
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        const permissionDenied = code === 'geo/permission-denied';
        lastStatus = 'error';
        setProximityStatus('error');
        if (!loggedErrorStreak) {
          loggedErrorStreak = true;
          logClientError('scan_proximity_check', err, { houseId });
        }
        if (permissionDenied) {
          callbacksRef.current.onError(
            'Location Access Needed',
            'Please turn on Location access for this page in your phone settings, then return here.',
            'We need your phone location to make sure you are inside the family house. Please allow Location access and return here.'
          );
        } else {
          callbacksRef.current.onError(
            'Checking Your Location',
            'Still checking where you are. Moving near a window can help indoors.',
            'Still checking where you are. Moving near a window can help indoors.'
          );
          scheduleRetry(ERROR_RETRY_MS);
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

    recheckRef.current = () => {
      void runCheck();
    };

    window.addEventListener('focus', handleRetryTrigger);
    window.addEventListener('online', handleRetryTrigger);
    document.addEventListener('visibilitychange', onVisibility);

    void runCheck();
    return () => {
      active = false;
      recheckRef.current = null;
      clearRetry();
      window.removeEventListener('focus', handleRetryTrigger);
      window.removeEventListener('online', handleRetryTrigger);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [houseId]);

  useEffect(() => {
    if (!isActive) return;
    if (
      lastAllowedAtRef.current > 0 &&
      Date.now() - lastAllowedAtRef.current > PROXIMITY_RECHECK_STALE_MS
    ) {
      recheckRef.current?.();
    }
  }, [isActive]);

  return proximityStatus;
}
