import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  AgentPlatformBackend,
  getAI,
  type AI,
} from 'firebase/ai';
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
} from 'firebase/app-check';
import {
  getAuth,
  GoogleAuthProvider,
  type Auth,
} from 'firebase/auth';
import {
  getFirestore,
  type Firestore,
} from 'firebase/firestore';
import {
  getFunctions,
  type Functions,
} from 'firebase/functions';
import {
  fetchAndActivate,
  getRemoteConfig,
  getString,
  type RemoteConfig,
} from 'firebase/remote-config';
import {
  getStorage,
  type FirebaseStorage,
} from 'firebase/storage';
import { logClientWarn } from './clientLogger';

export interface FirebaseModelNames {
  stage1Scout: string;
  stage2Coach: string;
  stage3Historian: string;
}

// Default stable Firebase AI Logic model names (current as of Dec 2026).
// Remote Config overrides these without needing a code redeploy.
export const DEFAULT_MODEL_NAMES: FirebaseModelNames = {
  stage1Scout: 'gemini-3.5-flash-lite',
  stage2Coach: 'gemini-helium',
  stage3Historian: 'gemini-4-neon',
};

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY as string | undefined,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID as string | undefined,
  appId: import.meta.env.VITE_FIREBASE_APP_ID as string | undefined,
};

export function isLiveFirebaseConfigured(): boolean {
  return Boolean(
    firebaseConfig.apiKey &&
      firebaseConfig.authDomain &&
      firebaseConfig.projectId &&
      firebaseConfig.appId
  );
}

export interface LiveFirebaseServices {
  app: FirebaseApp;
  auth: Auth;
  googleProvider: GoogleAuthProvider;
  db: Firestore;
  storage: FirebaseStorage;
  functions: Functions;
  ai: AI;
  remoteConfig: RemoteConfig;
}

let cachedServices: LiveFirebaseServices | null = null;
let cachedModelNames: FirebaseModelNames = { ...DEFAULT_MODEL_NAMES };

export function getLiveFirebaseServices(): LiveFirebaseServices | null {
  if (!isLiveFirebaseConfigured()) {
    return null;
  }
  if (cachedServices) {
    return cachedServices;
  }

  const app = initializeApp({
    apiKey: firebaseConfig.apiKey!,
    authDomain: firebaseConfig.authDomain!,
    projectId: firebaseConfig.projectId!,
    storageBucket: firebaseConfig.storageBucket,
    messagingSenderId: firebaseConfig.messagingSenderId,
    appId: firebaseConfig.appId!,
  });

  // App Check is required for Firebase AI Logic and callable Cloud Functions in production.
  const recaptchaKey = import.meta.env.VITE_RECAPTCHA_SITE_KEY as string | undefined;
  if (recaptchaKey) {
    initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(recaptchaKey),
      isTokenAutoRefreshEnabled: true,
    });
  } else {
    logClientWarn('missing_recaptcha_key', 'VITE_RECAPTCHA_SITE_KEY is empty');
  }

  const auth = getAuth(app);
  const googleProvider = new GoogleAuthProvider();
  googleProvider.setCustomParameters({ prompt: 'select_account' });

  const db = getFirestore(app);
  const storage = getStorage(app);
  const region = (import.meta.env.VITE_FUNCTIONS_REGION as string | undefined) || 'us-central1';
  const functions = getFunctions(app, region);
  // Uses AgentPlatformBackend (billed directly to the project's Blaze plan, global endpoint).
  const ai = getAI(app, { backend: new AgentPlatformBackend() });

  const remoteConfig = getRemoteConfig(app);
  remoteConfig.defaultConfig = {
    model_stage1_scout: DEFAULT_MODEL_NAMES.stage1Scout,
    model_stage2_coach: DEFAULT_MODEL_NAMES.stage2Coach,
    model_stage3_historian: DEFAULT_MODEL_NAMES.stage3Historian,
  };
  remoteConfig.settings.minimumFetchIntervalMillis = 60 * 60 * 1000;

  cachedServices = {
    app,
    auth,
    googleProvider,
    db,
    storage,
    functions,
    ai,
    remoteConfig,
  };

  fetchAndActivate(remoteConfig)
    .then(() => {
      cachedModelNames = {
        stage1Scout: getString(remoteConfig, 'model_stage1_scout') || DEFAULT_MODEL_NAMES.stage1Scout,
        stage2Coach: getString(remoteConfig, 'model_stage2_coach') || DEFAULT_MODEL_NAMES.stage2Coach,
        stage3Historian: getString(remoteConfig, 'model_stage3_historian') || DEFAULT_MODEL_NAMES.stage3Historian,
      };
    })
    .catch((err) => {
      logClientWarn(
        'remote_config_fetch_failed',
        err instanceof Error ? err.message : 'Remote Config fetch failed'
      );
    });

  return cachedServices;
}

export function getActiveModelNames(): FirebaseModelNames {
  return cachedModelNames;
}
