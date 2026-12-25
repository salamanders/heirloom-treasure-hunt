import { describe, expect, it } from 'vitest';
import { PlainEnglishError, toPlainEnglishError } from '../services/plainErrors';

describe('toPlainEnglishError', () => {
  const fallback = 'Something went wrong. Please try again.';

  it('replaces technical Firebase AI and Functions errors with plain English', () => {
    const aiErr = Object.assign(new Error('FirebaseError: AI: Fetch failed (AI/fetch-error).'), {
      code: 'AI/fetch-error',
    });
    expect(toPlainEnglishError(aiErr, fallback)).toBe(
      'We could not check that view right now. Please hold steady and try again.'
    );

    const internalErr = Object.assign(new Error('internal'), { code: 'functions/internal' });
    expect(toPlainEnglishError(internalErr, fallback)).toBe(
      'Something went wrong on our side. Please try again in a moment.'
    );

    const unmappedTech = new Error('TypeError: Cannot read JSON at https://example.com 503');
    expect(toPlainEnglishError(unmappedTech, fallback)).toBe(fallback);
  });

  it('maps auth, geo, storage, and timeout codes to clear sentences', () => {
    expect(
      toPlainEnglishError(Object.assign(new Error('popup'), { code: 'auth/popup-closed-by-user' }), fallback)
    ).toBe('Sign-in was closed before finishing. Please try again.');
    expect(
      toPlainEnglishError(Object.assign(new Error('denied'), { code: 'geo/permission-denied' }), fallback)
    ).toContain('allow Location access');
    expect(
      toPlainEnglishError(Object.assign(new Error('aborted'), { code: 'ai/timeout' }), fallback)
    ).toBe('That took a little too long. Please hold steady and try again.');
    expect(
      toPlainEnglishError(Object.assign(new Error('denied'), { code: 'storage/unauthorized' }), fallback)
    ).toContain('could not save that picture');
  });

  it('passes through clean server HttpsError messages and PlainEnglishError instances', () => {
    const serverMsg =
      'That six-digit code did not work at your current location. Please check the six numbers with your family and make sure you are at the house.';
    const serverErr = Object.assign(new Error(serverMsg), { code: 'functions/permission-denied' });
    expect(toPlainEnglishError(serverErr, fallback)).toBe(serverMsg);

    const cleanLocal = new PlainEnglishError('Please enter all six numbers.');
    expect(toPlainEnglishError(cleanLocal, fallback)).toBe('Please enter all six numbers.');

    const leakyServerErr = Object.assign(new Error('Missing HOUSE_CODE_PEPPER secret'), {
      code: 'functions/permission-denied',
    });
    expect(toPlainEnglishError(leakyServerErr, fallback)).toBe(fallback);
  });

  it('strips trailing HTTP status suffixes appended by Firebase Functions SDK', () => {
    const joinMsg =
      'That six-digit code did not work at your current location. Please check the six numbers with your family and make sure you are at the house.';
    const joinErr = Object.assign(new Error(`${joinMsg} [403]`), {
      code: 'functions/permission-denied',
    });
    expect(toPlainEnglishError(joinErr, fallback)).toBe(joinMsg);

    const quotaMsg = 'Too many tries. Please wait 15 minutes before trying another house code.';
    const quotaErr = Object.assign(new Error(`${quotaMsg} [429]`), {
      code: 'functions/resource-exhausted',
    });
    expect(toPlainEnglishError(quotaErr, fallback)).toBe(quotaMsg);
  });
});
