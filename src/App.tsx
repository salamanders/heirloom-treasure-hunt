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
import { toPlainEnglishError } from './services/plainErrors';

const SCREEN_TITLES: Record<AppScreen, string> = {
  welcome: 'Welcome | Hidden History',
  'house-gate': 'Join Family House | Hidden History',
  hunt: 'Look Around for Hidden History | Hidden History',
  leaderboard: "Our Family's Hidden History List | Hidden History",
};

function App() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [screen, setScreen] = useState<AppScreen>('welcome');
  const [houses, setHouses] = useState<HouseMembership[]>([]);
  const [activeHouse, setActiveHouse] = useState<HouseMembership | null>(null);
  const [returnScreenAfterGate, setReturnScreenAfterGate] = useState<'hunt' | 'leaderboard'>('leaderboard');
  const [checkingHouse, setCheckingHouse] = useState(false);
  const [treasures, setTreasures] = useState<TreasureRecord[]>([]);
  const [latestCompletedFind, setLatestCompletedFind] = useState<CompletedFindSummary | null>(null);
  const [backgroundError, setBackgroundError] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [uploadFiles, setUploadFiles] = useState<File[]>([]);
  const [uploadBatchKey, setUploadBatchKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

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
        const detail = toPlainEnglishError(error, 'Please try pointing at it again.');
        setBackgroundError(`Could not finish researching ${workingTitle}: ${detail}`);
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
      setScreen(nextScreen);
    }
  }

  useEffect(() => {
    document.title = SCREEN_TITLES[screen];
  }, [screen]);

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
        setScreen('welcome');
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
            setScreen(resolved.allOutside ? 'leaderboard' : 'hunt');
          } else {
            setActiveHouse(null);
            setScreen('house-gate');
          }
        })
        .catch((err) => {
          logClientError('getUserHouses', err);
          if (!active) return;
          setErrorMessage(
            toPlainEnglishError(err, 'Could not load your family house right now.')
          );
          setHouses([]);
          setActiveHouse(null);
          setScreen('house-gate');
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
      setErrorMessage(toPlainEnglishError(err, 'Sign-in could not finish.'));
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
      setHouses((prev) => [created, ...prev.filter((h) => h.houseId !== created.houseId)]);
      selectHouse(created, 'hunt');
      setInviteOpen(true);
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
            onCancel={
              activeHouse
                ? () => {
                    setErrorMessage(null);
                    setScreen(returnScreenAfterGate);
                  }
                : undefined
            }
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
              onViewLeaderboard={() => setScreen('leaderboard')}
              onOpenUpload={openPhotoPicker}
              onOpenInvite={() => setInviteOpen(true)}
              onSwitchOrAddHouse={() => {
                setErrorMessage(null);
                setReturnScreenAfterGate('hunt');
                setScreen('house-gate');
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
            onSelectHouse={(h) => selectHouse(h, 'leaderboard')}
            onAddAnotherHouse={() => {
              setErrorMessage(null);
              setReturnScreenAfterGate('leaderboard');
              setScreen('house-gate');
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
            onLookAround={() => {
              setErrorMessage(null);
              setScreen('hunt');
            }}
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
          onViewLeaderboard={() => setScreen('leaderboard')}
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
