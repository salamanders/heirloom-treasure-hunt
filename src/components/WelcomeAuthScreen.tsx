import { isLiveFirebaseConfigured } from '../services/firebase';
import { formatActionableError, type ActionableError } from '../services/plainErrors';

interface WelcomeAuthScreenProps {
  busy: boolean;
  errorMessage: ActionableError | null;
  onGoogleSignIn: () => void;
}

export function WelcomeAuthScreen({
  busy,
  errorMessage,
  onGoogleSignIn,
}: WelcomeAuthScreenProps) {
  const liveReady = isLiveFirebaseConfigured();

  return (
    <section className="calm-reveal">
      <h1>Hidden History</h1>
      <p>
        Sign in with your Google account to look around your family&apos;s house
        for hidden history and the stories behind each item.
      </p>

      {errorMessage && (
        <div role="alert" className="status-banner status-error">
          {formatActionableError(errorMessage)}
        </div>
      )}

      {!liveReady && (
        <div role="status" className="status-banner status-info">
          Firebase is not connected yet. Add your Firebase project keys in
          .env.local to sign in.
        </div>
      )}

      <button
        type="button"
        id="btn-google-signin"
        className="btn btn-primary btn-block"
        onClick={onGoogleSignIn}
        disabled={busy || !liveReady}
      >
        {busy ? 'Opening Google Sign-In...' : 'Sign In With Your Google Account'}
      </button>
    </section>
  );
}
