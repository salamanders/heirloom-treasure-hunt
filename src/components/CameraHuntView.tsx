import { useRef } from 'react';
import type {
  CompletedFindSummary,
  HouseMembership,
  TreasureRecord,
  UserProfile,
} from '../types/treasure';
import type { BackgroundResearchQueue } from '../services/backgroundResearch';
import { useCameraStream } from '../hooks/useCameraStream';
import { useHouseProximity } from '../hooks/useHouseProximity';
import { useTreasureScanner } from '../hooks/useTreasureScanner';
import { BottomActionBar } from './BottomActionBar';
import { MultiItemCropPicker } from './MultiItemCropPicker';

interface CameraHuntViewProps {
  user: UserProfile;
  house: HouseMembership;
  treasures: TreasureRecord[];
  researchQueue: BackgroundResearchQueue;
  latestCompletedFind: CompletedFindSummary | null;
  backgroundError: string | null;
  isActive?: boolean;
  onClearBackgroundError: () => void;
  onViewLeaderboard: () => void;
  onOpenInvite: () => void;
}

export function CameraHuntView({
  user,
  house,
  treasures,
  researchQueue,
  latestCompletedFind,
  backgroundError,
  isActive = true,
  onClearBackgroundError,
  onViewLeaderboard,
  onOpenInvite,
}: CameraHuntViewProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ensureCameraRef = useRef<
    ((reason: string, options?: { forceRestart?: boolean; allowRetryAfterDenied?: boolean }) => void) | null
  >(null);

  const scanner = useTreasureScanner({
    user,
    house,
    treasures,
    researchQueue,
    latestCompletedFind,
    isActive,
    videoRef,
    canvasRef,
    ensureCameraHealthyRef: ensureCameraRef,
    onClearBackgroundError,
  });

  const proximityStatus = useHouseProximity({
    houseId: house.houseId,
    houseNickname: house.nickname,
    isActive,
    onBlocked: scanner.handleProximityBlocked,
    onAllowed: scanner.handleProximityAllowed,
    onError: scanner.handleProximityError,
  });

  const { cameraError } = useCameraStream({
    videoRef,
    ensureCameraHealthyRef: ensureCameraRef,
    proximityStatus,
    isActive,
    onPageHidden: scanner.handlePageHiddenReset,
    onWakeFromBackground: scanner.wakeAndResetScanStateAfterSleep,
  });

  const isSheetStage =
    scanner.stage === 'outside-house-blocked' || scanner.stage === 'crop-picker';
  const activeError = scanner.errorBanner || backgroundError;

  return (
    <>
      {/* Live viewfinder stays permanently mounted so <video>.srcObject is never dropped. */}
      <div className="camera-fullscreen-shell" hidden={isSheetStage}>
        <h1 className="visually-hidden">Look Around for Treasures</h1>

        {activeError && (
          <div
            role="alert"
            className="status-banner status-error"
            style={{ margin: 'max(0.6rem, env(safe-area-inset-top, 0px)) 0.75rem 0' }}
          >
            {activeError}
          </div>
        )}

        {cameraError && (
          <div
            role="alert"
            className="status-banner status-warn"
            style={{ margin: 'max(0.6rem, env(safe-area-inset-top, 0px)) 0.75rem 0' }}
          >
            {cameraError}
          </div>
        )}

        <div className="camera-viewport">
          <video
            ref={videoRef}
            className="camera-video"
            playsInline
            muted
            autoPlay
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (v.paused && isActive) {
                v.play().catch(() => {});
              }
              scanner.repaintCurrentOverlays();
            }}
          />
          <canvas
            ref={canvasRef}
            className="camera-overlay-canvas"
            width={960}
            height={720}
            aria-hidden="true"
          />
        </div>

        <div className="camera-guidance-panel">
          <div role="status" aria-live="polite">
            <p className="camera-guidance-heading">{scanner.guidanceHeading}</p>
            <p className="camera-guidance-text">{scanner.guidanceText}</p>
          </div>
          <nav aria-label="Main choices" className="bottom-bar-actions">
            <button
              type="button"
              id="nav-leaderboard-btn"
              className="btn btn-secondary bottom-bar-btn"
              onClick={onViewLeaderboard}
            >
              Our Family&apos;s Treasure List
            </button>
            <button
              type="button"
              id="nav-invite-btn"
              className="btn btn-secondary bottom-bar-btn"
              onClick={onOpenInvite}
            >
              Invite Family
            </button>
          </nav>
        </div>
      </div>

      {isSheetStage && (
        <div className="hunt-padded-sheet stack-md">
          {activeError && (
            <div role="alert" className="status-banner status-error">
              {activeError}
            </div>
          )}

          {scanner.stage === 'outside-house-blocked' ? (
            <>
              <section>
                <h1>You Are Outside the 150-Meter House Boundary</h1>
                <p>{scanner.guidanceText}</p>
                <p>
                  Reading your family&apos;s already-saved items still works from
                  anywhere—even after you drive home.
                </p>
              </section>
              <BottomActionBar
                actions={[
                  {
                    id: 'btn-outside-view-list',
                    label: "Read Our Family's Saved Treasure List",
                    variant: 'primary',
                    onClick: onViewLeaderboard,
                  },
                ]}
              />
            </>
          ) : scanner.stage === 'crop-picker' ? (
            <MultiItemCropPicker
              candidates={scanner.scoutCandidates}
              onSelectCandidate={scanner.handleSelectCropCandidate}
              onSkipAndKeepLooking={scanner.handleSkipCropPicker}
            />
          ) : null}
        </div>
      )}
    </>
  );
}
