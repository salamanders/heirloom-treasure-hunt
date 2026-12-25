import { useEffect, useRef, useState } from 'react';
import type {
  AppScreen,
  HouseMembership,
  TreasureRecord,
  UserProfile,
} from './types/treasure';
import {
  clearPendingAuthRedirect,
  completePendingGoogleRedirect,
  createFamilyHouse,
  getUserHouse,
  hasPendingAuthRedirect,
  joinFamilyHouse,
  removeHouseTreasure,
  requestBrowserCoordinates,
  signInWithGoogle,
  subscribeToAuth,
  subscribeToHouseTreasures,
} from './services/houseService';
import { BackgroundResearchQueue } from './services/backgroundResearch';
import { WelcomeAuthScreen } from './components/WelcomeAuthScreen';
import { HouseGateScreen } from './components/HouseGateScreen';
import { InviteFamilyDialog } from './components/InviteFamilyDialog';
import { CameraHuntView } from './components/CameraHuntView';
import { HouseLeaderboardView } from './components/HouseLeaderboardView';
import { logClientError } from './services/clientLogger';

const SCREEN_TITLES: Record<AppScreen, string> = {
  welcome: 'Welcome | Family Heirloom Treasure Hunt',
  'house-gate': 'Join Family House | Family Heirloom Treasure Hunt',
  hunt: 'Look Around for Treasures | Family Heirloom Treasure Hunt',
  leaderboard: "Our Family's Treasure List | Family Heirloom Treasure Hunt",
};

export function App() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [screen, setScreen] = useState<AppScreen>('welcome');
  const [activeHouse, setActiveHouse] = useState<HouseMembership | null>(null);
  const [checkingHouse, setCheckingHouse] = useState(false);
  const [treasures, setTreasures] = useState<TreasureRecord[]>([]);
  const [latestCompletedFind, setLatestCompletedFind] = useState<TreasureRecord | null>(null);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [busy, setBusy] = useState(() => hasPendingAuthRedirect());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const treasuresRef = useRef<TreasureRecord[]>(treasures);
  treasuresRef.current = treasures;

  const researchQueueRef = useRef<BackgroundResearchQueue | null>(null);
  if (!researchQueueRef.current) {
    researchQueueRef.current = new BackgroundResearchQueue({
      maxConcurrency: 2,
      getLatestTreasures: () => treasuresRef.current,
      onTreasureSaved: ({ savedTreasure, updatedList }) => {
        setTreasures(updatedList);
        setLatestCompletedFind(savedTreasure);
      },
      onJobError: ({ workingTitle, error }) => {
        const detail =
          error instanceof Error ? error.message : 'Please try pointing at it again.';
        setBackgroundError(`Could not finish researching ${workingTitle}: ${detail}`);
      },
    });
  }

  useEffect(() => {
    document.title = SCREEN_TITLES[screen];
  }, [screen]);

  // Listen to live Firebase Auth (including same-tab mobile redirect completion) and load the user's single family house.
  useEffect(() => {
    let active = true;

    completePendingGoogleRedirect()
      .catch((err) => {
        logClientError('google_redirect_result', err);
        if (!active) return;
        setErrorMessage(err instanceof Error ? err.message : 'Sign-in could not finish.');
      })
      .finally(() => {
        if (active) setBusy(false);
      });

    const unsub = subscribeToAuth((fbUser) => {
      if (!active) return;
      if (!fbUser) {
        setUser(null);
        setActiveHouse(null);
        setCheckingHouse(false);
        setScreen('welcome');
        return;
      }

      setBusy(false);
      setUser(fbUser);
      setCheckingHouse(true);
      getUserHouse(fbUser)
        .then((house) => {
          if (!active) return;
          if (house) {
            setActiveHouse(house);
            setScreen('hunt');
          } else {
            setActiveHouse(null);
            setScreen('house-gate');
          }
        })
        .catch((err) => {
          logClientError('getUserHouse', err);
          if (!active) return;
          setActiveHouse(null);
          setScreen('house-gate');
        })
        .finally(() => {
          if (active) setCheckingHouse(false);
        });
    });

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted && active) {
        clearPendingAuthRedirect();
        setBusy(false);
      }
    };
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      active = false;
      window.removeEventListener('pageshow', handlePageShow);
      unsub();
    };
  }, []);

  // Subscribe to collaborative house treasure leaderboard (works after driving home).
  useEffect(() => {
    if (!user || !activeHouse) {
      setTreasures([]);
      return;
    }
    return subscribeToHouseTreasures(activeHouse.houseId, setTreasures);
  }, [activeHouse, user]);

  async function handleGoogleSignIn() {
    setBusy(true);
    setErrorMessage(null);
    let redirecting = false;
    try {
      const signedInProfile = await signInWithGoogle();
      if (!signedInProfile) {
        redirecting = true;
      }
    } catch (err) {
      logClientError('google_sign_in', err);
      setErrorMessage(err instanceof Error ? err.message : 'Sign-in could not finish.');
    } finally {
      if (!redirecting) {
        setBusy(false);
      }
    }
  }

  async function handleJoinHouse(sixDigitCode: string) {
    if (!user) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const coords = await requestBrowserCoordinates();
      const joined = await joinFamilyHouse(sixDigitCode, coords);
      setActiveHouse(joined);
      setScreen('hunt');
    } catch (err) {
      logClientError('join_house', err);
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Could not join that family house. Check the six numbers and your distance.'
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateHouse(nickname: string) {
    if (!user) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const coords = await requestBrowserCoordinates();
      const created = await createFamilyHouse(nickname, coords);
      setActiveHouse(created);
      setInviteOpen(true);
      setScreen('hunt');
    } catch (err) {
      logClientError('create_house', err);
      setErrorMessage(
        err instanceof Error ? err.message : 'Could not create the house right now.'
      );
    } finally {
      setBusy(false);
    }
  }

  const isHuntScreen = screen === 'hunt' && Boolean(user && activeHouse);

  return (
    <div className={isHuntScreen ? 'app-shell app-shell-hunt' : 'app-shell'}>
      <a href="#main-content" className="skip-link">
        Skip to main screen
      </a>

      <main
        id="main-content"
        className={isHuntScreen ? 'main-content main-content-hunt' : 'main-content'}
      >
        {checkingHouse && (screen === 'welcome' || screen === 'house-gate') && (
          <section>
            <p style={{ margin: 0 }}>Loading your family house...</p>
          </section>
        )}

        {!checkingHouse && screen === 'welcome' && (
          <WelcomeAuthScreen
            busy={busy}
            errorMessage={errorMessage}
            onGoogleSignIn={() => void handleGoogleSignIn()}
          />
        )}

        {!checkingHouse && screen === 'house-gate' && user && (
          <HouseGateScreen
            user={user}
            busy={busy}
            errorMessage={errorMessage}
            onJoinHouse={(code) => void handleJoinHouse(code)}
            onCreateHouse={(nickname) => void handleCreateHouse(nickname)}
          />
        )}

        {screen === 'hunt' && user && activeHouse && (
          <CameraHuntView
            user={user}
            house={activeHouse}
            treasures={treasures}
            researchQueue={researchQueueRef.current!}
            latestCompletedFind={latestCompletedFind}
            backgroundError={backgroundError}
            onClearBackgroundError={() => setBackgroundError(null)}
            onViewLeaderboard={() => setScreen('leaderboard')}
            onOpenInvite={() => setInviteOpen(true)}
          />
        )}

        {screen === 'leaderboard' && activeHouse && (
          <HouseLeaderboardView
            houseNickname={activeHouse.nickname}
            treasures={treasures}
            onRemoveTreasure={async (treasureId) => {
              const updated = await removeHouseTreasure({
                houseId: activeHouse.houseId,
                treasureId,
                existingTreasures: treasuresRef.current,
              });
              researchQueueRef.current?.forgetTreasure(treasureId);
              setTreasures(updated);
              setLatestCompletedFind((prev) => (prev?.id === treasureId ? null : prev));
            }}
            onLookAround={() => {
              setErrorMessage(null);
              setScreen('hunt');
            }}
            onOpenInvite={() => setInviteOpen(true)}
          />
        )}
      </main>

      <InviteFamilyDialog
        open={inviteOpen}
        house={activeHouse}
        onClose={() => setInviteOpen(false)}
        onHouseUpdated={setActiveHouse}
      />
    </div>
  );
}

export default App;
