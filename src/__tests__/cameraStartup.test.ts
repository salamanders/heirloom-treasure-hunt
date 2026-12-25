import { describe, expect, it } from 'vitest';
import {
  isCameraStartReady,
  isTransientCameraStartError,
  streamHasLiveVideoTrack,
} from '../vision/cameraStartup';

describe('Camera startup sequencing and recovery helpers', () => {
  it('starts the camera only after proximity is allowed and the tab is visible', () => {
    expect(isCameraStartReady({ proximityStatus: 'checking', visibilityState: 'visible' })).toBe(
      false
    );
    expect(isCameraStartReady({ proximityStatus: 'blocked', visibilityState: 'visible' })).toBe(
      false
    );
    expect(isCameraStartReady({ proximityStatus: 'error', visibilityState: 'visible' })).toBe(
      false
    );
    expect(isCameraStartReady({ proximityStatus: 'allowed', visibilityState: 'hidden' })).toBe(
      false
    );
    expect(isCameraStartReady({ proximityStatus: 'allowed', visibilityState: 'visible' })).toBe(
      true
    );
  });

  it('recognizes transient mobile permission/hardware/abort startup errors for single retry', () => {
    const makeErr = (name: string) => Object.assign(new Error('err'), { name });
    expect(isTransientCameraStartError(makeErr('NotAllowedError'))).toBe(true);
    expect(isTransientCameraStartError(makeErr('PermissionDeniedError'))).toBe(true);
    expect(isTransientCameraStartError(makeErr('AbortError'))).toBe(true);
    expect(isTransientCameraStartError(makeErr('NotReadableError'))).toBe(true);
    expect(isTransientCameraStartError(makeErr('OverconstrainedError'))).toBe(false);
    expect(isTransientCameraStartError('plain string')).toBe(false);
  });

  it('detects whether a MediaStream still has at least one live video track', () => {
    expect(streamHasLiveVideoTrack(null)).toBe(false);
    expect(streamHasLiveVideoTrack(undefined)).toBe(false);

    const endedStream = {
      getVideoTracks: () => [{ readyState: 'ended' } as MediaStreamTrack],
    } as unknown as MediaStream;
    expect(streamHasLiveVideoTrack(endedStream)).toBe(false);

    const liveStream = {
      getVideoTracks: () => [{ readyState: 'live' } as MediaStreamTrack],
    } as unknown as MediaStream;
    expect(streamHasLiveVideoTrack(liveStream)).toBe(true);
  });
});
