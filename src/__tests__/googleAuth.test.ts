import { beforeEach, describe, expect, it, vi } from 'vitest';
import { onAuthStateChanged, signInWithPopup } from 'firebase/auth';
import { getLiveFirebaseServices, type LiveFirebaseServices } from '../services/firebase';
import { signInWithGoogle, subscribeToAuth } from '../services/houseService';

vi.mock('firebase/auth', () => ({
  onAuthStateChanged: vi.fn(),
  signInWithPopup: vi.fn(),
}));

vi.mock('../services/firebase', () => ({
  getLiveFirebaseServices: vi.fn(),
}));

const fakeServices = {
  auth: { name: 'test-auth' },
  googleProvider: { providerId: 'google.com' },
} as unknown as LiveFirebaseServices;

describe('Standard Firebase Google Sign-In', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses standard signInWithPopup and maps the returned Firebase user', async () => {
    vi.mocked(getLiveFirebaseServices).mockReturnValue(fakeServices);
    vi.mocked(signInWithPopup).mockResolvedValue({
      user: {
        uid: 'uid-123',
        displayName: 'Grandma Rose',
        email: 'rose@example.com',
      },
    } as Awaited<ReturnType<typeof signInWithPopup>>);

    const profile = await signInWithGoogle();

    expect(signInWithPopup).toHaveBeenCalledTimes(1);
    expect(signInWithPopup).toHaveBeenCalledWith(
      fakeServices.auth,
      fakeServices.googleProvider
    );
    expect(profile).toEqual({
      uid: 'uid-123',
      displayName: 'Grandma Rose',
      email: 'rose@example.com',
    });
  });

  it('subscribes via onAuthStateChanged and maps signed-in and signed-out states', () => {
    vi.mocked(getLiveFirebaseServices).mockReturnValue(fakeServices);
    const unsubSpy = vi.fn();
    let capturedListener: ((fbUser: unknown) => void) | undefined;

    vi.mocked(onAuthStateChanged).mockImplementation((_auth, nextOrObserver) => {
      capturedListener = nextOrObserver as (fbUser: unknown) => void;
      return unsubSpy;
    });

    const seen: Array<unknown> = [];
    const unsub = subscribeToAuth((u) => seen.push(u));

    expect(onAuthStateChanged).toHaveBeenCalledTimes(1);
    capturedListener?.({
      uid: 'uid-456',
      displayName: null,
      email: 'uncle.bob@example.com',
    });
    capturedListener?.(null);

    expect(seen).toEqual([
      {
        uid: 'uid-456',
        displayName: 'uncle.bob',
        email: 'uncle.bob@example.com',
      },
      null,
    ]);

    unsub();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
  });

  it('immediately reports null user when Firebase is not configured', () => {
    vi.mocked(getLiveFirebaseServices).mockReturnValue(null);
    const onUser = vi.fn();

    subscribeToAuth(onUser);

    expect(onUser).toHaveBeenCalledWith(null);
    expect(onAuthStateChanged).not.toHaveBeenCalled();
  });
});
