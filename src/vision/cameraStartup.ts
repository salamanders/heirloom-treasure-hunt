export type ProximityGateStatus = 'checking' | 'allowed' | 'blocked' | 'error';

/**
 * Errors that frequently occur transiently on mobile Safari / Chrome right after
 * returning from an OAuth redirect, app switch, or concurrent permission prompt.
 */
export function isTransientCameraStartError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  return (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    name === 'AbortError' ||
    name === 'NotReadableError'
  );
}

export function streamHasLiveVideoTrack(stream: MediaStream | null | undefined): boolean {
  if (!stream || typeof stream.getVideoTracks !== 'function') {
    return false;
  }
  return stream.getVideoTracks().some((track) => track.readyState === 'live');
}

export function isCameraStartReady(params: {
  proximityStatus: ProximityGateStatus;
  visibilityState: DocumentVisibilityState;
}): boolean {
  return params.proximityStatus === 'allowed' && params.visibilityState === 'visible';
}
