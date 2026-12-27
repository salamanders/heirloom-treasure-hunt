import { useEffect, useRef, useState } from 'react';
import type {
  AppScreen,
  CompletedFindSummary,
  HouseMembership,
  TreasureRecord,
  UserProfile,
} from './types/treasure';
import {
  createFamilyHouse,
  getUserHouses,
  houseHasFewTreasures,
  joinFamilyHouse,
  removeHouseTreasure,
  requestBrowserCoordinates,
  reserveHouseResearchQuota,
  resolveStartingHouse,
  signInWithGoogle,
  subscribeToAuth,
  subscribeToHouseTreasures,
} from './services/houseService';
import { removeTreasureFromList } from './services/treasureMerge';
import { BackgroundResearchQueue } from './services/backgroundResearch';
import { WelcomeAuthScreen } from './components/WelcomeAuthScreen';
import { HouseGateScreen } from './components/HouseGateScreen';
import { CameraHuntView } from './components/CameraHuntView';
import { HouseLeaderboardView } from './components/HouseLeaderboardView';
import { InviteFamilyDialog } from './components/InviteFamilyDialog';
import { UploadPhotosDialog } from './components/UploadPhotosDialog';
import { logClientError } from './services/clientLogger';
import {
  createActionableError,
  toActionableError,
  type ActionableError,
} from './services/plainErrors';

const SCREEN_TITLES: Record<AppScreen, string> = {
  welcome: 'Welcome | Hidden History',
  'house-gate': 'Join Family House | Hidden History',
  hunt: 'Look Around for Hidden History | Hidden History',
  leaderboard: "Our Family's Hidden History List | Hidden History",
};

interface AppHistoryState {
  hhNav: true;
  depth: number;
  screen: AppScreen;
  treasureId: string | null;
}

const VALID_SCREENS = new Set<AppScreen>(['welcome', 'house-gate', 'hunt', 'leaderboard']);

function parseHistoryState(raw: unknown): AppHistoryState | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<AppHistoryState>;
  if (candidate.hhNav !== true) return null;
  if (
    typeof candidate.depth !== 'number' ||
    !Number.isInteger(candidate.depth) ||
    candidate.depth < 0
  ) {
    return null;
  }
  if (typeof candidate.screen !== 'string' || !VALID_SCREENS.has(candidate.screen as AppScreen)) {
    return null;
  }
  if (candidate.treasureId !== null && typeof candidate.treasureId !== 'string') {
    return null;
  }
  return {
    hhNav: true,
    depth: candidate.depth,
    screen: candidate.screen as AppScreen,
    treasureId: candidate.treasureId ?? null,
  };
}

function App() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [screen, setScreen] = useState<AppScreen>('welcome');
  const [selectedTreasureId, setSelectedTreasureId] = useState<string | null>(null);
  const [houses, setHouses] = useState<HouseMembership[]>([]);
  const [activeHouse, setActiveHouse] = useState<HouseMembership | null>(null);
  const [returnScreenAfterGate, setReturnScreenAfterGate] = useState<'hunt' | 'leaderboard'>('leaderboard');
  const [checkingHouse, setCheckingHouse] = useState(false);
  const [treasures, setTreasures] = useState<TreasureRecord[]>([]);
  const [latestCompletedFind, setLatestCompletedFind] = useState<CompletedFindSummary | null>(null);
  const [backgroundError, setBackgroundError] = useState<ActionableError | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [uploadFiles, setUploadFiles] = useState<File[]>([]);
  const [uploadBatchKey, setUploadBatchKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<ActionableError | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  // Mirror browser history entries so in-app buttons stay aligned with swipe/back navigation.
  const navStackRef = useRef<Array<{ screen: AppScreen; treasureId: string | null }>>([
    { screen: 'welcome', treasureId: null },
  ]);
  const currentDepthRef = useRef(0);
  const authContextRef = useRef<{ hasUser: boolean; hasActiveHouse: boolean }>({
    hasUser: false,
    hasActiveHouse: false,
  });
  authContextRef.current = {
    hasUser: Boolean(user),
    hasActiveHouse: Boolean(activeHouse),
  };

  function replaceHistoryView(nextScreen: AppScreen, nextTreasureId: string | null = null) {
    const depth = currentDepthRef.current;
    const state: AppHistoryState = {
      hhNav: true,
      depth,
      screen: nextScreen,
      treasureId: nextTreasureId,
    };
    navStackRef.current = navStackRef.current.slice(0, depth + 1);
    navStackRef.current[depth] = { screen: nextScreen, treasureId: nextTreasureId };
    window.history.replaceState(state, '');
    setScreen(nextScreen);
    setSelectedTreasureId(nextTreasureId);
  }

  function pushHistoryView(nextScreen: AppScreen, nextTreasureId: string | null = null) {
    const current = navStackRef.current[currentDepthRef.current];
    if (current && current.screen === nextScreen && current.treasureId === nextTreasureId) {
      setScreen(nextScreen);
      setSelectedTreasureId(nextTreasureId);
      return;
    }
    const nextDepth = currentDepthRef.current + 1;
    const state: AppHistoryState = {
      hhNav: true,
      depth: nextDepth,
      screen: nextScreen,
      treasureId: nextTreasureId,
    };
    navStackRef.current = navStackRef.current.slice(0, nextDepth);
    navStackRef.current.push({ screen: nextScreen, treasureId: nextTreasureId });
    currentDepthRef.current = nextDepth;
    window.history.pushState(state, '');
    setScreen(nextScreen);
    setSelectedTreasureId(nextTreasureId);
  }

  function closeTreasureToList() {
    const depth = currentDepthRef.current;
    const prev = depth > 0 ? navStackRef.current[depth - 1] : undefined;
    if (prev && prev.screen === 'leaderboard' && prev.treasureId === null) {
      window.history.back();
      return;
    }
    replaceHistoryView('leaderboard', null);
  }

  function seedListHomeThenPushHunt() {
    const baseState: AppHistoryState = {
      hhNav: true,
      depth: 0,
      screen: 'leaderboard',
      treasureId: null,
    };
    const huntState: AppHistoryState = {
      hhNav: true,
      depth: 1,
      screen: 'hunt',
      treasureId: null,
    };
    navStackRef.current = [
      { screen: 'leaderboard', treasureId: null },
      { screen: 'hunt', treasureId: null },
    ];
    currentDepthRef.current = 1;
    window.history.replaceState(baseState, '');
    window.history.pushState(huntState, '');
    setScreen('hunt');
    setSelectedTreasureId(null);
  }

  function openCameraOverList() {
    setErrorMessage(null);
    const depth = currentDepthRef.current;
    const current = navStackRef.current[depth];
    const prev = depth > 0 ? navStackRef.current[depth - 1] : undefined;
    // Replacing Detail with Camera ensures swipe-right from Camera returns to List, not Detail.
    if (
      current?.screen === 'leaderboard' &&
      current.treasureId !== null &&
      prev?.screen === 'leaderboard' &&
      prev.treasureId === null
    ) {
      replaceHistoryView('hunt', null);
      return;
    }
    pushHistoryView('hunt', null);
  }

  function navigateToList() {
    const depth = currentDepthRef.current;
    for (let i = depth - 1; i >= 0; i--) {
      const entry = navStackRef.current[i];
      if (entry?.screen === 'leaderboard' && entry.treasureId === null) {
        window.history.go(i - depth);
        return;
      }
    }
    pushHistoryView('leaderboard', null);
  }

  function cancelHouseGate() {
    setErrorMessage(null);
    const depth = currentDepthRef.current;
    const prev = depth > 0 ? navStackRef.current[depth - 1] : undefined;
    if (prev && prev.screen === returnScreenAfterGate && prev.treasureId === null) {
      window.history.back();
      return;
    }
    replaceHistoryView(returnScreenAfterGate, null);
  }

  const researchQueueRef = useRef<BackgroundResearchQueue | null>(null);
  if (!researchQueueRef.current) {
    researchQueueRef.current = new BackgroundResearchQueue({
      maxConcurrency: 2,
      closerWaitMs: 0,
      checkQuotaFn: reserveHouseResearchQuota,
      onTreasureSaved: ({ completedFind }) => {
        setLatestCompletedFind(completedFind);
      },
      onJobError: ({ workingTitle, error }) => {
        const actionable = toActionableError(error, {
          whatHappened: `Could not finish researching ${workingTitle}.`,
          howToFix: 'Please try pointing at it again.',
        });
        setBackgroundError(
          createActionableError(
            `Could not finish researching ${workingTitle}: ${actionable.whatHappened}`,
            actionable.howToFix,
            actionable.code
          )
        );
      },
    });
  }

  function openPhotoPicker() {
    const input = photoInputRef.current;
    if (!input) return;
    input.value = '';
    input.click();
  }

  function handlePhotosSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (picked.length === 0) return;
    setUploadFiles(picked);
    setUploadBatchKey((prev) => prev + 1);
  }

  function selectHouse(next: HouseMembership, nextScreen?: AppScreen) {
    setActiveHouse(next);
    setUploadFiles([]);
    setLatestCompletedFind(null);
    setBackgroundError(null);
    setErrorMessage(null);
    if (nextScreen) {
      const depth = currentDepthRef.current;
      const current = navStackRef.current[depth];
      const prev = depth > 0 ? navStackRef.current[depth - 1] : undefined;
      if (nextScreen === 'hunt' && current?.screen === 'house-gate' && depth === 0) {
        // First house created/joined from gate: keep History List right behind Camera.
        seedListHomeThenPushHunt();
      } else if (
        current?.screen === 'house-gate' &&
        prev &&
        prev.screen === nextScreen &&
        prev.treasureId === null
      ) {
        window.history.back();
      } else {
        replaceHistoryView(nextScreen, null);
      }
    } else {
      setSelectedTreasureId(null);
    }
  }

  const activeTreasureTitle =
    screen === 'leaderboard' && selectedTreasureId
      ? treasures.find((t) => t.id === selectedTreasureId)?.title ?? null
      : null;

  useEffect(() => {
    document.title = activeTreasureTitle
      ? `${activeTreasureTitle} | Hidden History`
      : SCREEN_TITLES[screen];
  }, [activeTreasureTitle, screen]);

  // Keep React screens synced when the user swipes back/forward or presses the browser Back button.
  useEffect(() => {
    function handlePopState(event: PopStateEvent) {
      const parsed = parseHistoryState(event.state);
      if (!parsed) return;

      const { hasUser, hasActiveHouse } = authContextRef.current;
      let targetScreen = parsed.screen;
      let targetTreasureId = parsed.treasureId;

      if (!hasUser) {
        targetScreen = 'welcome';
        targetTreasureId = null;
      } else if (!hasActiveHouse && (targetScreen === 'hunt' || targetScreen === 'leaderboard')) {
        targetScreen = 'house-gate';
        targetTreasureId = null;
      }

      if (targetScreen !== 'leaderboard') {
        targetTreasureId = null;
      }

      currentDepthRef.current = parsed.depth;
      navStackRef.current[parsed.depth] = {
        screen: targetScreen,
        treasureId: targetTreasureId,
      };
      setErrorMessage(null);
      setScreen(targetScreen);
      setSelectedTreasureId(targetTreasureId);
    }

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  // Listen to live Firebase Auth and load the user's joined family houses,
  // auto-opening whichever house they are physically standing in via GPS.
  useEffect(() => {
    let active = true;

    const unsub = subscribeToAuth((fbUser) => {
      if (!active) return;
      if (!fbUser) {
        setAuthReady(true);
        setUser(null);
        setHouses([]);
        setActiveHouse(null);
        setCheckingHouse(false);
        replaceHistoryView('welcome', null);
        return;
      }

      setAuthReady(true);
      setBusy(false);
      setUser(fbUser);
      setCheckingHouse(true);
      getUserHouses(fbUser)
        .then(async (loadedHouses) => {
          if (!active) return;
          setHouses(loadedHouses);
          const resolved = await resolveStartingHouse(loadedHouses);
          if (!active) return;
          if (resolved) {
            setActiveHouse(resolved.house);
            const openScannerShortcut =
              resolved.matchedByGps &&
              !resolved.allOutside &&
              (await houseHasFewTreasures(resolved.house.houseId));
            if (!active) return;
            if (openScannerShortcut) {
              seedListHomeThenPushHunt();
            } else {
              replaceHistoryView('leaderboard', null);
            }
          } else {
            setActiveHouse(null);
            replaceHistoryView('house-gate', null);
          }
        })
        .catch((err) => {
          logClientError('getUserHouses', err);
          if (!active) return;
          setErrorMessage(
            toActionableError(err, {
              whatHappened: 'Could not load your family house right now.',
              howToFix: 'Please check your internet connection and reload this page.',
            })
          );
          setHouses([]);
          setActiveHouse(null);
          replaceHistoryView('house-gate', null);
        })
        .finally(() => {
          if (active) setCheckingHouse(false);
        });
    });

    return () => {
      active = false;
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
    try {
      await signInWithGoogle();
    } catch (err) {
      logClientError('google_sign_in', err);
      setErrorMessage(
        toActionableError(err, {
          whatHappened: 'Sign-in could not finish.',
          howToFix: 'Please tap Sign In With Your Google Account and try again.',
        })
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleJoinHouse(sixDigitCode: string) {
    if (!user) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const coords = await requestBrowserCoordinates();
      const joined = await joinFamilyHouse(sixDigitCode, coords);
      setHouses((prev) => [joined, ...prev.filter((h) => h.houseId !== joined.houseId)]);
      selectHouse(joined, 'hunt');
    } catch (err) {
      logClientError('join_house', err);
      setErrorMessage(
        toActionableError(err, {
          whatHappened: 'Could not join that family house.',
          howToFix: 'Please check the six numbers and make sure you are inside the house.',
        })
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
      setHouses((prev) => [created, ...prev.filter((h) => h.houseId !== created.houseId)]);
      selectHouse(created, 'hunt');
      setInviteOpen(true);
    } catch (err) {
      logClientError('create_house', err);
      setErrorMessage(
        toActionableError(err, {
          whatHappened: 'Could not create the house right now.',
          howToFix: 'Please check your location and internet connection, then try again.',
        })
      );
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

      <input
        ref={photoInputRef}
        id="house-photo-upload-input"
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={handlePhotosSelected}
      />

      <main
        id="main-content"
        className={isHuntScreen ? 'main-content main-content-hunt' : 'main-content'}
      >
        {(!authReady || checkingHouse) && (screen === 'welcome' || screen === 'house-gate') && (
          <section>
            <p role="status" style={{ margin: 0 }}>
              Loading your family house...
            </p>
          </section>
        )}

        {authReady && !checkingHouse && screen === 'welcome' && (
          <WelcomeAuthScreen
            busy={busy}
            errorMessage={errorMessage}
            onGoogleSignIn={() => void handleGoogleSignIn()}
          />
        )}

        {authReady && !checkingHouse && screen === 'house-gate' && user && (
          <HouseGateScreen
            user={user}
            busy={busy}
            errorMessage={errorMessage}
            existingHouses={houses}
            activeHouse={activeHouse}
            onSelectExistingHouse={(h) => selectHouse(h, returnScreenAfterGate)}
            onCancel={activeHouse ? cancelHouseGate : undefined}
            onJoinHouse={(code) => void handleJoinHouse(code)}
            onCreateHouse={(nickname) => void handleCreateHouse(nickname)}
          />
        )}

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
              onViewLeaderboard={navigateToList}
              onOpenUpload={openPhotoPicker}
              onOpenInvite={() => setInviteOpen(true)}
              onSwitchOrAddHouse={() => {
                setErrorMessage(null);
                setReturnScreenAfterGate('hunt');
                pushHistoryView('house-gate', null);
              }}
            />
          </div>
        )}

        {screen === 'leaderboard' && activeHouse && (
          <HouseLeaderboardView
            houseNickname={activeHouse.nickname}
            treasures={treasures}
            houses={houses}
            activeHouseId={activeHouse.houseId}
            selectedTreasureId={selectedTreasureId}
            onSelectTreasure={(treasureId) => pushHistoryView('leaderboard', treasureId)}
            onCloseTreasure={closeTreasureToList}
            onSelectHouse={(h) => selectHouse(h, 'leaderboard')}
            onAddAnotherHouse={() => {
              setErrorMessage(null);
              setReturnScreenAfterGate('leaderboard');
              pushHistoryView('house-gate', null);
            }}
            onRemoveTreasure={async (treasureId) => {
              await removeHouseTreasure({
                houseId: activeHouse.houseId,
                treasureId,
              });
              researchQueueRef.current?.forgetTreasure(treasureId);
              setTreasures((prev) => removeTreasureFromList(prev, treasureId));
              setLatestCompletedFind((prev) => (prev?.id === treasureId ? null : prev));
            }}
            onLookAround={openCameraOverList}
            onOpenUpload={openPhotoPicker}
            onOpenInvite={() => setInviteOpen(true)}
          />
        )}
      </main>

      {user && activeHouse && uploadFiles.length > 0 && (
        <UploadPhotosDialog
          open={uploadFiles.length > 0}
          files={uploadFiles}
          batchKey={uploadBatchKey}
          user={user}
          house={activeHouse}
          existingTreasures={treasures}
          researchQueue={researchQueueRef.current!}
          onPickDifferentPhotos={openPhotoPicker}
          onViewLeaderboard={navigateToList}
          onClose={() => setUploadFiles([])}
        />
      )}

      {inviteOpen && (
        <InviteFamilyDialog
          open={inviteOpen}
          house={activeHouse}
          onClose={() => setInviteOpen(false)}
          onHouseUpdated={(updated) => {
            setActiveHouse(updated);
            setHouses((prev) => [
              updated,
              ...prev.filter(
                (h) => h.houseId !== updated.houseId && h.houseId !== activeHouse?.houseId
              ),
            ]);
          }}
        />
      )}
    </div>
  );
}

export default App;
