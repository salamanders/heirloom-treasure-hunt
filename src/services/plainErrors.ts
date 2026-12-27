/**
 * Error class whose message is already written in plain everyday English for display.
 */
export class PlainEnglishError extends Error {
  readonly code?: string;
  readonly howToFix?: string;

  constructor(message: string, code?: string, howToFix?: string) {
    super(message);
    this.name = 'PlainEnglishError';
    this.code = code;
    this.howToFix = howToFix;
  }
}

declare const ACTIONABLE_ERROR_BRAND: unique symbol;

/**
 * Branded contract for every user-facing error rendered in the UI.
 * Prevents raw error strings or unverified objects from being shown without
 * both a plain-English explanation and a concrete recovery step.
 */
export interface ActionableError {
  readonly whatHappened: string;
  readonly howToFix: string;
  readonly code?: string;
  readonly [ACTIONABLE_ERROR_BRAND]: true;
}

export interface ActionableErrorFallback {
  readonly whatHappened: string;
  readonly howToFix: string;
}

const KNOWN_ERROR_CODE_ENTRIES: Record<string, ActionableErrorFallback> = {
  // Firebase Auth
  'auth/popup-closed-by-user': {
    whatHappened: 'Sign-in was closed before finishing.',
    howToFix: 'Please tap Sign In With Your Google Account to try again.',
  },
  'auth/cancelled-popup-request': {
    whatHappened: 'Sign-in was cancelled.',
    howToFix: 'Please tap Sign In With Your Google Account to try again.',
  },
  'auth/popup-blocked': {
    whatHappened: 'Your browser blocked the sign-in window.',
    howToFix: 'Please allow pop-ups for this site and tap Sign In again.',
  },
  'auth/network-request-failed': {
    whatHappened: 'No internet connection right now.',
    howToFix: 'Please check your connection and try again.',
  },
  'auth/too-many-requests': {
    whatHappened: 'Too many sign-in tries right now.',
    howToFix: 'Please wait a few minutes and try again.',
  },
  'auth/user-disabled': {
    whatHappened: 'This Google account cannot sign in right now.',
    howToFix: 'Please sign in with a different Google account.',
  },

  // Geolocation
  'geo/unavailable-api': {
    whatHappened: 'Your phone browser cannot share location.',
    howToFix: 'Please open this page in Safari on iPhone or Chrome on Android.',
  },
  'geo/permission-denied': {
    whatHappened: 'We need your phone location to make sure you are inside the family house.',
    howToFix: 'Please allow Location access in your phone settings and try again.',
  },
  'geo/position-unavailable': {
    whatHappened: 'We could not read your phone location right now.',
    howToFix: 'Moving closer to a window can help indoors, then try again.',
  },
  'geo/timeout': {
    whatHappened: 'Getting your location took too long.',
    howToFix: 'Moving closer to a window can help indoors, then try again.',
  },

  // AI
  'ai/timeout': {
    whatHappened: 'That took a little too long.',
    howToFix: 'Please hold steady and try again.',
  },
  AbortError: {
    whatHappened: 'That took a little too long.',
    howToFix: 'Please hold steady and try again.',
  },
  'ai/app-check-missing': {
    whatHappened: 'This app could not confirm its safety check right now.',
    howToFix: 'Please reload the page and try again.',
  },

  // Storage
  'storage/unauthorized': {
    whatHappened: 'We could not save that picture to your family house.',
    howToFix: 'Please make sure you are signed in and try again.',
  },
  'storage/retry-limit-exceeded': {
    whatHappened: 'Saving that picture took too long.',
    howToFix: 'Please check your connection and try again.',
  },

  // Cloud Functions
  'functions/unavailable': {
    whatHappened: 'Could not reach the family house service right now.',
    howToFix: 'Please check your connection and try again.',
  },
  'functions/unauthenticated': {
    whatHappened: 'You are not signed in yet.',
    howToFix: 'Please sign in with your Google account first.',
  },
  'functions/internal': {
    whatHappened: 'Something went wrong on our side.',
    howToFix: 'Please try again in a moment.',
  },
  'functions/unknown': {
    whatHappened: 'Something went wrong on our side.',
    howToFix: 'Please try again in a moment.',
  },
  'functions/failed-precondition': {
    whatHappened: 'This house setup is not ready yet.',
    howToFix: 'Please try again in a moment.',
  },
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

function sanitizeSentence(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || LOOKS_TECHNICAL_RE.test(trimmed)) {
    return fallback.trim();
  }
  return trimmed;
}

/**
 * Constructs a branded ActionableError guaranteed to include both what happened
 * and a plain-English recovery step without technical jargon.
 */
export function createActionableError(
  whatHappened: string,
  howToFix: string,
  code?: string
): ActionableError {
  const safeWhat = sanitizeSentence(whatHappened, 'Something went wrong.');
  const safeFix = sanitizeSentence(howToFix, 'Please try again in a moment.');
  return {
    whatHappened: safeWhat,
    howToFix: safeFix,
    ...(code ? { code } : {}),
  } as ActionableError;
}

/**
 * Formats an ActionableError into calm, plain everyday English for display.
 * Avoids repeating howToFix if whatHappened already ends with the same sentence.
 */
export function formatActionableError(err: ActionableError): string {
  const what = err.whatHappened.trim();
  const fix = err.howToFix.trim();
  if (!fix) return what;
  const normalizedWhat = what.toLowerCase();
  const normalizedFix = fix.replace(/[.!?]+$/, '').toLowerCase();
  if (normalizedFix && normalizedWhat.includes(normalizedFix)) {
    return what;
  }
  const sep = /[.!?]$/.test(what) ? ' ' : '. ';
  return `${what}${sep}${fix}`;
}

/**
 * Converts technical Firebase/browser errors into a branded ActionableError.
 * Never leaks stack traces, FirebaseError codes, HTTP statuses, or internal names.
 */
export function toActionableError(
  err: unknown,
  fallback: ActionableErrorFallback
): ActionableError {
  const code = extractCode(err);
  if (code && KNOWN_ERROR_CODE_ENTRIES[code]) {
    const entry = KNOWN_ERROR_CODE_ENTRIES[code];
    return createActionableError(entry.whatHappened, entry.howToFix, code);
  }
  if (code.startsWith('auth/')) {
    return createActionableError(
      'Sign-in could not finish.',
      'Please tap Sign In With Your Google Account and try again.',
      code
    );
  }
  if (code.startsWith('AI/') || code.startsWith('ai/')) {
    return createActionableError(
      'We could not check that view right now.',
      'Please hold steady and try again.',
      code
    );
  }

  if (err instanceof Error && err.message.trim().length > 0) {
    const isPassthroughFn = PASSTHROUGH_FUNCTION_CODES.has(code);
    const msg = isPassthroughFn
      ? err.message.trim().replace(/\s*\[\d{3}\]$/, '').trim()
      : err.message.trim();
    const allowPassthrough = err instanceof PlainEnglishError || isPassthroughFn;
    if (allowPassthrough && msg.length > 0 && !LOOKS_TECHNICAL_RE.test(msg)) {
      const customFix =
        err instanceof PlainEnglishError && err.howToFix?.trim()
          ? err.howToFix.trim()
          : fallback.howToFix;
      return createActionableError(msg, customFix, code || undefined);
    }
  }

  return createActionableError(fallback.whatHappened, fallback.howToFix, code || undefined);
}
