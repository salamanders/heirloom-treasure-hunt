import { isLiveFirebaseConfigured } from '../services/firebase';

interface WelcomeAuthScreenProps {
  busy: boolean;
  errorMessage: string | null;
  onGoogleSignIn: () => void;
}

export function WelcomeAuthScreen({
  busy,
  errorMessage,
  onGoogleSignIn,
}: WelcomeAuthScreenProps) {
  const liveReady = isLiveFirebaseConfigured();

  return (
    <section className="ledger-card calm-reveal">
      <h1>Family Heirloom Treasure Hunt</h1>
      <p>
        Sign in with your Google account to look around your family&apos;s house
        for heirloom treasures and the stories behind them.
      </p>

      {errorMessage && (
        <div role="alert" className="status-banner status-error">
          {errorMessage}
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
