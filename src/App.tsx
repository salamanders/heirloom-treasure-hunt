import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import type {
  AppScreen,
  CompletedFindSummary,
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
  reserveHouseResearchQuota,
  signInWithGoogle,
  subscribeToAuth,
  subscribeToHouseTreasures,
} from './services/houseService';
import { removeTreasureFromList } from './services/treasureMerge';
import { BackgroundResearchQueue } from './services/backgroundResearch';
import { WelcomeAuthScreen } from './components/WelcomeAuthScreen';
import { HouseGateScreen } from './components/HouseGateScreen';
import { logClientError } from './services/clientLogger';
import { toPlainEnglishError } from './services/plainErrors';

const CameraHuntView = lazy(() =>
  import('./components/CameraHuntView').then((m) => ({ default: m.CameraHuntView }))
);
const HouseLeaderboardView = lazy(() =>
  import('./components/HouseLeaderboardView').then((m) => ({ default: m.HouseLeaderboardView }))
);
const InviteFamilyDialog = lazy(() =>
  import('./components/InviteFamilyDialog').then((m) => ({ default: m.InviteFamilyDialog }))
);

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
  const [houseLoadError, setHouseLoadError] = useState<string | null>(null);
  const [treasures, setTreasures] = useState<TreasureRecord[]>([]);
  const [latestCompletedFind, setLatestCompletedFind] = useState<CompletedFindSummary | null>(null);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [busy, setBusy] = useState(() => hasPendingAuthRedirect());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const researchQueueRef = useRef<BackgroundResearchQueue | null>(null);
  if (!researchQueueRef.current) {
    researchQueueRef.current = new BackgroundResearchQueue({
      maxConcurrency: 2,
      closerWaitMs: 4_500,
      checkQuotaFn: reserveHouseResearchQuota,
      onTreasureSaved: ({ completedFind }) => {
        setLatestCompletedFind(completedFind);
      },
      onJobError: ({ workingTitle, error }) => {
        const detail = toPlainEnglishError(error, 'Please try pointing at it again.');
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
    let houseRetryTimer: number | undefined;
    let currentRetryUser: UserProfile | null = null;

    const clearHouseRetry = () => {
      if (houseRetryTimer !== undefined) {
        window.clearTimeout(houseRetryTimer);
        houseRetryTimer = undefined;
      }
    };

    const loadHouseForUser = (fbUser: UserProfile) => {
      clearHouseRetry();
      currentRetryUser = fbUser;
      setCheckingHouse(true);
      getUserHouse(fbUser)
        .then((house) => {
          if (!active || currentRetryUser?.uid !== fbUser.uid) return;
          setHouseLoadError(null);
          if (house) {
            setActiveHouse(house);
            setScreen('hunt');
          } else {
            setActiveHouse(null);
            setScreen('house-gate');
          }
          setCheckingHouse(false);
        })
        .catch((err) => {
          logClientError('getUserHouse', err);
          if (!active || currentRetryUser?.uid !== fbUser.uid) return;
          setHouseLoadError('Having trouble loading your family house right now. Trying again...');
          houseRetryTimer = window.setTimeout(() => {
            if (active && currentRetryUser?.uid === fbUser.uid) {
              loadHouseForUser(fbUser);
            }
          }, 10_000);
        });
    };

    completePendingGoogleRedirect()
      .catch((err) => {
        logClientError('google_redirect_result', err);
        if (!active) return;
        setErrorMessage(toPlainEnglishError(err, 'Sign-in could not finish.'));
      })
      .finally(() => {
        if (active) setBusy(false);
      });

    const unsub = subscribeToAuth((fbUser) => {
      if (!active) return;
      clearHouseRetry();
      if (!fbUser) {
        currentRetryUser = null;
        setUser(null);
        setActiveHouse(null);
        setHouseLoadError(null);
        setCheckingHouse(false);
        setScreen('welcome');
        return;
      }

      setBusy(false);
      setUser(fbUser);
      loadHouseForUser(fbUser);
    });

    const handleOnline = () => {
      if (active && currentRetryUser && houseRetryTimer !== undefined) {
        loadHouseForUser(currentRetryUser);
      }
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted && active) {
        clearPendingAuthRedirect();
        setBusy(false);
      }
    };
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('online', handleOnline);

    return () => {
      active = false;
      clearHouseRetry();
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('online', handleOnline);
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
      setErrorMessage(toPlainEnglishError(err, 'Sign-in could not finish.'));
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
        toPlainEnglishError(
          err,
          'Could not join that family house. Check the six numbers and your distance.'
        )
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
      setErrorMessage(toPlainEnglishError(err, 'Could not create the house right now.'));
    } finally {
      setBusy(false);
    }
  }

  const isHuntScreen = screen === 'hunt' && Boolean(user && activeHouse);
  const keepHuntMounted = Boolean(user && activeHouse && (screen === 'hunt' || screen === 'leaderboard'));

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
            <p role="status" style={{ margin: 0 }}>
              {houseLoadError || 'Loading your family house...'}
            </p>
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

        <Suspense
          fallback={
            <section>
              <p style={{ margin: 0 }}>Loading...</p>
            </section>
          }
        >
          {keepHuntMounted && user && activeHouse && (
            <div
              className={isHuntScreen ? 'spa-view-active' : 'spa-view-hidden'}
              aria-hidden={!isHuntScreen}
              inert={!isHuntScreen}
            >
              <CameraHuntView
                key={activeHouse.houseId}
                user={user}
                house={activeHouse}
                treasures={treasures}
                researchQueue={researchQueueRef.current!}
                latestCompletedFind={latestCompletedFind}
                backgroundError={backgroundError}
                isActive={isHuntScreen}
                onClearBackgroundError={() => setBackgroundError(null)}
                onViewLeaderboard={() => setScreen('leaderboard')}
                onOpenInvite={() => setInviteOpen(true)}
              />
            </div>
          )}

          {screen === 'leaderboard' && activeHouse && (
            <HouseLeaderboardView
              houseNickname={activeHouse.nickname}
              treasures={treasures}
              onRemoveTreasure={async (treasureId) => {
                await removeHouseTreasure({
                  houseId: activeHouse.houseId,
                  treasureId,
                });
                researchQueueRef.current?.forgetTreasure(treasureId);
                setTreasures((prev) => removeTreasureFromList(prev, treasureId));
                setLatestCompletedFind((prev) => (prev?.id === treasureId ? null : prev));
              }}
              onLookAround={() => {
                setErrorMessage(null);
                setScreen('hunt');
              }}
              onOpenInvite={() => setInviteOpen(true)}
            />
          )}
        </Suspense>
      </main>

      {inviteOpen && (
        <Suspense fallback={null}>
          <InviteFamilyDialog
            open={inviteOpen}
            house={activeHouse}
            onClose={() => setInviteOpen(false)}
            onHouseUpdated={setActiveHouse}
          />
        </Suspense>
      )}
    </div>
  );
}

export default App;
