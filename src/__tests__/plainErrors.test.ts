import { describe, expect, it } from 'vitest';
import {
  PlainEnglishError,
  createActionableError,
  formatActionableError,
  toActionableError,
} from '../services/plainErrors';

const FALLBACK = {
  whatHappened: 'Something went wrong.',
  howToFix: 'Please try again in a moment.',
};

describe('ActionableError contract', () => {
  it('always produces non-empty whatHappened and howToFix and blocks technical jargon', () => {
    const clean = createActionableError('Could not save item.', 'Check Wi-Fi and try again.', 'net/1');
    expect(clean.whatHappened).toBe('Could not save item.');
    expect(clean.howToFix).toBe('Check Wi-Fi and try again.');
    expect(clean.code).toBe('net/1');
    expect(formatActionableError(clean)).toBe('Could not save item. Check Wi-Fi and try again.');

    const redacted = createActionableError('FirebaseError: HTTP 500 JSON', '   ');
    expect(redacted.whatHappened).toBe('Something went wrong.');
    expect(redacted.howToFix).toBe('Please try again in a moment.');
  });

  it('adds punctuation and avoids repeating howToFix when already included in whatHappened', () => {
    const noPeriod = createActionableError('Could not reach house', 'Try again');
    expect(formatActionableError(noPeriod)).toBe('Could not reach house. Try again');

    const alreadyIncluded = createActionableError(
      'We could not sign in. Please try again in a moment.',
      'Please try again in a moment.'
    );
    expect(formatActionableError(alreadyIncluded)).toBe(
      'We could not sign in. Please try again in a moment.'
    );
  });

  it('maps known auth, geo, ai, storage, and functions error codes with recovery steps', () => {
    const geoDenied = toActionableError({ code: 'geo/permission-denied' }, FALLBACK);
    expect(geoDenied.whatHappened).toContain('location');
    expect(geoDenied.howToFix).toContain('Location access');

    const userDisabled = toActionableError({ code: 'auth/user-disabled' }, FALLBACK);
    expect(userDisabled.howToFix).toContain('different Google account');

    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    const timeout = toActionableError(abortErr, FALLBACK);
    expect(timeout.code).toBe('AbortError');
    expect(timeout.howToFix).toContain('hold steady');
  });

  it('falls back cleanly for auth/* and ai/* unknown codes and non-object errors', () => {
    const authUnknown = toActionableError({ code: 'auth/some-new-error' }, FALLBACK);
    expect(authUnknown.whatHappened).toBe('Sign-in could not finish.');
    expect(authUnknown.howToFix).toContain('Sign In');

    const aiUnknown = toActionableError({ code: 'AI/rate-limited' }, FALLBACK);
    expect(aiUnknown.whatHappened).toBe('We could not check that view right now.');
    expect(aiUnknown.howToFix).toContain('hold steady');

    const rawString = toActionableError('TypeError: boom', FALLBACK);
    expect(rawString.whatHappened).toBe(FALLBACK.whatHappened);
    expect(rawString.howToFix).toBe(FALLBACK.howToFix);
  });

  it('passes through calm PlainEnglishError and allowlisted Cloud Function messages only', () => {
    const customPlain = new PlainEnglishError(
      'Photo 1 could not be opened.',
      'photo/bad',
      'Choose a standard JPEG or PNG photo.'
    );
    const mappedPlain = toActionableError(customPlain, FALLBACK);
    expect(mappedPlain.whatHappened).toBe('Photo 1 could not be opened.');
    expect(mappedPlain.howToFix).toBe('Choose a standard JPEG or PNG photo.');

    const fnErr = Object.assign(new Error('That house code does not match. [403]'), {
      code: 'functions/permission-denied',
    });
    const mappedFn = toActionableError(fnErr, FALLBACK);
    expect(mappedFn.whatHappened).toBe('That house code does not match.');
    expect(mappedFn.howToFix).toBe(FALLBACK.howToFix);

    const leakedTechnical = new PlainEnglishError('FirebaseError: internal 500');
    const safe = toActionableError(leakedTechnical, FALLBACK);
    expect(safe.whatHappened).toBe(FALLBACK.whatHappened);
    expect(safe.howToFix).toBe(FALLBACK.howToFix);
  });
});
