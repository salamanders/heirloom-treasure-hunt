import { describe, expect, it } from 'vitest';
import { resolveFirebaseAuthDomain } from '../services/firebase';
import { shouldPreferRedirectSignIn } from '../services/houseService';

describe('Mobile Safari same-tab Google Sign-In selection', () => {
  it('matches authDomain to the current Firebase Hosting hostname for same-origin redirects', () => {
    expect(
      resolveFirebaseAuthDomain(
        'vibe-coding-sandbox.firebaseapp.com',
        'vibe-coding-sandbox',
        'vibe-coding-sandbox.web.app'
      )
    ).toBe('vibe-coding-sandbox.web.app');

    expect(
      resolveFirebaseAuthDomain(
        'vibe-coding-sandbox.firebaseapp.com',
        'vibe-coding-sandbox',
        'vibe-coding-sandbox.firebaseapp.com'
      )
    ).toBe('vibe-coding-sandbox.firebaseapp.com');

    expect(
      resolveFirebaseAuthDomain(
        'vibe-coding-sandbox.firebaseapp.com',
        'vibe-coding-sandbox',
        'localhost'
      )
    ).toBe('vibe-coding-sandbox.firebaseapp.com');
  });

  it('prefers same-tab redirect on iPhone, iPad (including desktop UA), and Android when same-origin', () => {
    expect(
      shouldPreferRedirectSignIn({
        currentHostname: 'vibe-coding-sandbox.web.app',
        authDomain: 'vibe-coding-sandbox.web.app',
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
      })
    ).toBe(true);

    expect(
      shouldPreferRedirectSignIn({
        currentHostname: 'vibe-coding-sandbox.web.app',
        authDomain: 'vibe-coding-sandbox.web.app',
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
        maxTouchPoints: 5,
      })
    ).toBe(true);

    expect(
      shouldPreferRedirectSignIn({
        currentHostname: 'vibe-coding-sandbox.web.app',
        authDomain: 'vibe-coding-sandbox.web.app',
        userAgent:
          'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Mobile Safari/537.36',
        maxTouchPoints: 5,
      })
    ).toBe(true);
  });

  it('keeps popup flow on desktop browsers and when authDomain differs (e.g. localhost)', () => {
    expect(
      shouldPreferRedirectSignIn({
        currentHostname: 'vibe-coding-sandbox.web.app',
        authDomain: 'vibe-coding-sandbox.web.app',
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        maxTouchPoints: 0,
      })
    ).toBe(false);

    expect(
      shouldPreferRedirectSignIn({
        currentHostname: 'localhost',
        authDomain: 'vibe-coding-sandbox.firebaseapp.com',
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1',
        maxTouchPoints: 5,
      })
    ).toBe(false);
  });
});
