import { useEffect, useRef, useState } from 'react';
import {
  checkScanProximity,
  requestBrowserCoordinates,
} from '../services/houseService';
import { logClientError } from '../services/clientLogger';
import { createActionableError, type ActionableError } from '../services/plainErrors';

export type ProximityGateStatus = 'checking' | 'allowed' | 'blocked' | 'error';

interface UseHouseProximityOptions {
  houseId: string;
  onBlocked: (distanceMeters: number, maxRadiusMeters?: number) => void;
  onAllowed: () => void;
  onError: (heading: string, text: string, banner: ActionableError) => void;
}

/**
 * Verifies once on entry that the phone is within 150m of the family house
 * before turning on the camera.
 */
export function useHouseProximity({
  houseId,
  onBlocked,
  onAllowed,
  onError,
}: UseHouseProximityOptions): ProximityGateStatus {
  const [proximityStatus, setProximityStatus] = useState<ProximityGateStatus>('checking');
  const callbacksRef = useRef({ onBlocked, onAllowed, onError });
  callbacksRef.current = { onBlocked, onAllowed, onError };

  useEffect(() => {
    let active = true;
    setProximityStatus('checking');

    (async () => {
      try {
        const coords = await requestBrowserCoordinates();
        const check = await checkScanProximity({ houseId }, coords);
        if (!active) return;
        if (!check.allowed) {
          setProximityStatus('blocked');
          callbacksRef.current.onBlocked(check.distanceMeters, check.maxRadiusMeters);
        } else {
          setProximityStatus('allowed');
          callbacksRef.current.onAllowed();
        }
      } catch (err) {
        if (!active) return;
        const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
        setProximityStatus('error');
        logClientError('scan_proximity_check', err, { houseId });
        if (code === 'geo/permission-denied') {
          callbacksRef.current.onError(
            'Location Access Needed',
            'Please turn on Location access for this page in your phone settings, then reload this page.',
            createActionableError(
              'We need your phone location to make sure you are inside the family house.',
              'Please allow Location access in your phone settings and reload this page.',
              'geo/permission-denied'
            )
          );
        } else {
          callbacksRef.current.onError(
            'Could Not Check Your Location',
            'We could not confirm your phone location right now. Moving near a window and reloading this page can help indoors.',
            createActionableError(
              'We could not confirm your phone location right now.',
              'Moving near a window and reloading this page can help indoors.',
              typeof code === 'string' ? code : undefined
            )
          );
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [houseId]);

  return proximityStatus;
}
