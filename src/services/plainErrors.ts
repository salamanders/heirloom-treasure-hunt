/**
 * Error class whose message is already written in plain everyday English for display.
 */
export class PlainEnglishError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'PlainEnglishError';
    this.code = code;
  }
}

const KNOWN_ERROR_CODE_MESSAGES: Record<string, string> = {
  // Firebase Auth
  'auth/popup-closed-by-user': 'Sign-in was closed before finishing. Please try again.',
  'auth/cancelled-popup-request': 'Sign-in was cancelled. Please try again.',
  'auth/popup-blocked':
    'Your browser blocked the sign-in window. Please allow pop-ups and try again.',
  'auth/network-request-failed':
    'No internet connection right now. Please check your connection and try again.',
  'auth/too-many-requests':
    'Too many sign-in tries right now. Please wait a few minutes and try again.',
  'auth/user-disabled': 'This Google account cannot sign in right now.',

  // Geolocation
  'geo/unavailable-api':
    'Your phone browser cannot share location. Please try Safari on iPhone or Chrome on Android.',
  'geo/permission-denied':
    'We need your phone location to make sure you are inside the family house. Please allow Location access and try again.',
  'geo/position-unavailable':
    'We could not read your phone location right now. Moving closer to a window can help indoors.',
  'geo/timeout':
    'Getting your location took too long. Moving closer to a window can help indoors.',

  // AI
  'ai/timeout': 'That took a little too long. Please hold steady and try again.',
  AbortError: 'That took a little too long. Please hold steady and try again.',
  'ai/app-check-missing':
    'This app could not confirm its safety check right now. Please reload the page.',

  // Storage
  'storage/unauthorized':
    'We could not save that picture to your family house. Please make sure you are signed in and try again.',
  'storage/retry-limit-exceeded':
    'Saving that picture took too long. Please check your connection and try again.',

  // Cloud Functions
  'functions/unavailable':
    'Could not reach the family house service right now. Please check your connection and try again.',
  'functions/unauthenticated': 'Please sign in with your Google account first.',
  'functions/internal': 'Something went wrong on our side. Please try again in a moment.',
  'functions/unknown': 'Something went wrong on our side. Please try again in a moment.',
  'functions/failed-precondition':
    'This house setup is not ready yet. Please try again in a moment.',
};

const PASSTHROUGH_FUNCTION_CODES = new Set([
  'functions/invalid-argument',
  'functions/permission-denied',
  'functions/already-exists',
  'functions/resource-exhausted',
  'functions/not-found',
]);

const LOOKS_TECHNICAL_RE =
  /FirebaseError|HttpsError|\binternal\b|fetch-error|TypeError|SyntaxError|JSON|CORS|App Check|HOUSE_CODE_PEPPER|https?:\/\/|\b[45]\d\d\b/i;

function extractCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && code.trim()) return code.trim();
  if (err instanceof Error && err.name === 'AbortError') return 'AbortError';
  return '';
}

/**
 * Converts technical Firebase/browser errors into calm, plain everyday English.
 * Never leaks stack traces, FirebaseError codes, HTTP statuses, or internal names.
 */
export function toPlainEnglishError(err: unknown, fallback: string): string {
  const code = extractCode(err);
  if (code && KNOWN_ERROR_CODE_MESSAGES[code]) {
    return KNOWN_ERROR_CODE_MESSAGES[code];
  }
  if (code.startsWith('auth/')) {
    return 'Sign-in could not finish. Please try again.';
  }
  if (code.startsWith('AI/') || code.startsWith('ai/')) {
    return 'We could not check that view right now. Please hold steady and try again.';
  }

  if (err instanceof Error && err.message.trim().length > 0) {
    const isPassthroughFn = PASSTHROUGH_FUNCTION_CODES.has(code);
    const msg = isPassthroughFn
      ? err.message.trim().replace(/\s*\[\d{3}\]$/, '').trim()
      : err.message.trim();
    const allowPassthrough = err instanceof PlainEnglishError || isPassthroughFn;
    if (allowPassthrough && msg.length > 0 && !LOOKS_TECHNICAL_RE.test(msg)) {
      return msg;
    }
  }

  return fallback;
}
