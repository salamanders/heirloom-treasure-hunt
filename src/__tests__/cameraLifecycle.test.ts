import { describe, expect, it, vi } from 'vitest';
import {
  CameraRestartLimiter,
  didTimerJumpAcrossSleep,
  evaluateCameraStreamHealth,
  isCameraPermissionError,
  openRearCameraWithFallback,
  stopMediaStream,
  type MediaStreamLike,
  type VideoElementHealthInput,
  type VideoStreamTrackLike,
} from '../vision/cameraLifecycle';

function makeTrack(overrides: Partial<VideoStreamTrackLike> = {}): VideoStreamTrackLike {
  return {
    readyState: 'live',
    enabled: true,
    muted: false,
    stop: vi.fn(),
    ...overrides,
  };
}

function makeStream(tracks: VideoStreamTrackLike[]): MediaStreamLike {
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks,
  };
}

function makeVideo(overrides: Partial<VideoElementHealthInput> = {}): VideoElementHealthInput {
  return {
    readyState: 4,
    videoWidth: 1280,
    videoHeight: 720,
    paused: false,
    ended: false,
    ...overrides,
  };
}

describe('Camera lifecycle recovery helpers', () => {
  it('flags missing, ended, muted, and paused streams as unhealthy while recognizing live streams', () => {
    expect(evaluateCameraStreamHealth(null, makeVideo())).toMatchObject({
      healthy: false,
      reason: 'no_stream',
    });

    const endedTrack = makeTrack({ readyState: 'ended' });
    expect(evaluateCameraStreamHealth(makeStream([endedTrack]), makeVideo())).toMatchObject({
      healthy: false,
      hasLiveTrack: false,
      reason: 'track_ended',
    });

    const mutedTrack = makeTrack({ muted: true });
    expect(evaluateCameraStreamHealth(makeStream([mutedTrack]), makeVideo())).toMatchObject({
      healthy: false,
      hasLiveTrack: true,
      hasUnmutedLiveTrack: false,
      reason: 'track_muted',
    });

    const liveTrack = makeTrack();
    expect(
      evaluateCameraStreamHealth(makeStream([liveTrack]), makeVideo({ paused: true }))
    ).toMatchObject({
      healthy: false,
      hasUnmutedLiveTrack: true,
      isPaused: true,
      reason: 'video_paused',
    });

    expect(evaluateCameraStreamHealth(makeStream([liveTrack]), makeVideo())).toMatchObject({
      healthy: true,
      videoReady: true,
      reason: 'ok',
    });
  });

  it('detects OS sleep gaps when timer jumps 5s+ between ticks', () => {
    expect(didTimerJumpAcrossSleep(0, 10_000)).toBe(false);
    expect(didTimerJumpAcrossSleep(10_000, 10_450)).toBe(false);
    expect(didTimerJumpAcrossSleep(10_000, 15_000)).toBe(true);
    expect(didTimerJumpAcrossSleep(10_000, 75_000)).toBe(true);
  });

  it('rate-limits rapid camera restarts and resets cleanly on foreground return', () => {
    const limiter = new CameraRestartLimiter(3, 12_000);
    expect(limiter.canRestart(1_000)).toBe(true);
    limiter.recordRestart(1_000);
    limiter.recordRestart(2_000);
    limiter.recordRestart(3_000);
    expect(limiter.canRestart(4_000)).toBe(false);

    // Unlocks after the 12s window elapses.
    expect(limiter.canRestart(13_500)).toBe(true);

    // Or unlocks immediately when explicitly reset on page resume.
    limiter.recordRestart(13_500);
    limiter.recordRestart(13_600);
    limiter.recordRestart(13_700);
    expect(limiter.canRestart(13_800)).toBe(false);
    limiter.reset();
    expect(limiter.canRestart(13_800)).toBe(true);
  });

  it('falls back across camera constraints on OverconstrainedError but aborts on permission denial', async () => {
    const fakeStream = {} as MediaStream;
    const getUserMedia = vi
      .fn<() => Promise<MediaStream>>()
      .mockRejectedValueOnce(Object.assign(new Error('bad res'), { name: 'OverconstrainedError' }))
      .mockResolvedValueOnce(fakeStream);

    const acquired = await openRearCameraWithFallback(getUserMedia);
    expect(acquired).toBe(fakeStream);
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    const deniedErr = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    expect(isCameraPermissionError(deniedErr)).toBe(true);
    const deniedMock = vi.fn<() => Promise<MediaStream>>().mockRejectedValue(deniedErr);
    await expect(openRearCameraWithFallback(deniedMock)).rejects.toThrow('denied');
    expect(deniedMock).toHaveBeenCalledTimes(1);
  });

  it('stops all tracks safely during cleanup', () => {
    const track1 = makeTrack({
      stop: vi.fn(() => {
        throw new Error('already stopped');
      }),
    });
    const track2 = makeTrack();
    stopMediaStream(makeStream([track1, track2]));
    expect(track1.stop).toHaveBeenCalledTimes(1);
    expect(track2.stop).toHaveBeenCalledTimes(1);
  });
});
