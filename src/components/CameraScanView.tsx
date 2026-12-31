import { useEffect, useMemo, useRef } from 'react';
import type {
  CompletedFindSummary,
  FloatingWorldTag,
  HouseMembership,
  HistoryItem,
  UserProfile,
} from '../types/history';
import type { BackgroundResearchQueue } from '../services/backgroundResearch';
import { useCameraStream } from '../hooks/useCameraStream';
import { useHouseProximity } from '../hooks/useHouseProximity';
import { useHistoryScanner } from '../hooks/useHistoryScanner';
import { formatActionableError, type ActionableError } from '../services/plainErrors';
import { BottomActionBar } from './BottomActionBar';

interface CameraScanViewProps {
  user: UserProfile;
  house: HouseMembership;
  items: HistoryItem[];
  researchQueue: BackgroundResearchQueue;
  latestCompletedFind: CompletedFindSummary | null;
  backgroundError: ActionableError | null;
  isActive?: boolean;
  onClearBackgroundError: () => void;
  onViewLeaderboard: () => void;
  onOpenUpload?: () => void;
  onOpenInvite: () => void;
  onProximityChange?: (houseId: string, inRange: boolean) => void;
  onSwitchOrAddHouse?: () => void;
}

interface PositionedWorldTag {
  tag: FloatingWorldTag;
  leftPct: number;
  topPct: number;
}

/**
 * Anchors floating world callouts to each item's 2D bounding box while keeping
 * multi-line pills well clear of the bottom guidance bar (top <= 68%) and side edges,
 * and placing full-height items (like a chair filling the screen) comfortably inside the box.
 */
function layoutFloatingWorldTags(tags: FloatingWorldTag[]): PositionedWorldTag[] {
  const placed: PositionedWorldTag[] = [];
  for (const tag of tags) {
    const [ymin, xmin, ymax, xmax] = tag.box2d;
    const centerX = Math.max(24, Math.min(76, (xmin + xmax) / 20));

    let anchorY: number;
    if (ymin >= 175) {
      anchorY = Math.max(8, Math.min(66, ymin / 10 - 7));
    } else if (ymax <= 640) {
      anchorY = Math.max(8, Math.min(68, ymax / 10 + 3));
    } else {
      // Tall or full-screen item (such as a chair or cabinet): center comfortably in upper-middle of the item.
      anchorY = Math.max(16, Math.min(54, (ymin + ymax) / 20 - 6));
    }

    for (const prev of placed) {
      if (Math.abs(prev.leftPct - centerX) < 36 && Math.abs(prev.topPct - anchorY) < 14) {
        const nudgedDown = prev.topPct + 15;
        anchorY = nudgedDown <= 68 ? nudgedDown : Math.max(8, prev.topPct - 15);
      }
    }

    anchorY = Math.max(8, Math.min(68, anchorY));

    placed.push({
      tag,
      leftPct: Math.round(centerX * 10) / 10,
      topPct: Math.round(anchorY * 10) / 10,
    });
  }
  return placed;
}

export function CameraScanView({
  user,
  house,
  items,
  researchQueue,
  latestCompletedFind,
  backgroundError,
  isActive = true,
  onClearBackgroundError,
  onViewLeaderboard,
  onOpenUpload,
  onOpenInvite,
  onProximityChange,
  onSwitchOrAddHouse,
}: CameraScanViewProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const scanner = useHistoryScanner({
    user,
    house,
    items,
    researchQueue,
    latestCompletedFind,
    isActive,
    videoRef,
    canvasRef,
    onClearBackgroundError,
  });

  const proximityStatus = useHouseProximity({
    houseId: house.houseId,
    onBlocked: scanner.handleProximityBlocked,
    onAllowed: scanner.handleProximityAllowed,
    onError: scanner.handleProximityError,
  });

  const onProximityChangeRef = useRef(onProximityChange);
  onProximityChangeRef.current = onProximityChange;

  useEffect(() => {
    if (proximityStatus === 'allowed' || proximityStatus === 'blocked' || proximityStatus === 'error') {
      onProximityChangeRef.current?.(house.houseId, proximityStatus === 'allowed');
    }
  }, [house.houseId, proximityStatus]);

  const { cameraError } = useCameraStream({
    videoRef,
    proximityStatus,
    isActive,
    onPageHidden: scanner.handlePageHiddenReset,
    onWakeFromBackground: scanner.wakeAndResetScanStateAfterSleep,
  });

  const positionedTags = useMemo(
    () => layoutFloatingWorldTags(scanner.floatingTags),
    [scanner.floatingTags]
  );

  const isSheetStage = scanner.stage === 'outside-house-blocked';
  const activeError = scanner.errorBanner || backgroundError;

  return (
    <>
      {/* Live viewfinder stays permanently mounted so <video>.srcObject is never dropped. */}
      <div className="camera-fullscreen-shell" hidden={isSheetStage}>
        <h1 className="visually-hidden">Look Around for Hidden History</h1>

        {activeError && (
          <div
            role="alert"
            className="status-banner status-error"
            style={{ margin: 'max(0.6rem, env(safe-area-inset-top, 0px)) 0.75rem 0' }}
          >
            {formatActionableError(activeError)}
          </div>
        )}

        {cameraError && (
          <div
            role="alert"
            className="status-banner status-warn"
            style={{ margin: 'max(0.6rem, env(safe-area-inset-top, 0px)) 0.75rem 0' }}
          >
            {formatActionableError(cameraError)}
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
            className={`camera-overlay-canvas${scanner.overlaysVisible ? '' : ' is-faded'}`}
            width={960}
            height={720}
            aria-hidden="true"
          />

          <div
            className={`world-tags-layer${scanner.overlaysVisible && positionedTags.length > 0 ? '' : ' is-faded'}`}
            aria-hidden={!scanner.overlaysVisible || positionedTags.length === 0}
          >
            {[...positionedTags]
              .sort((a, b) => {
                const areaA = (a.tag.box2d[2] - a.tag.box2d[0]) * (a.tag.box2d[3] - a.tag.box2d[1]);
                const areaB = (b.tag.box2d[2] - b.tag.box2d[0]) * (b.tag.box2d[3] - b.tag.box2d[1]);
                return areaB - areaA;
              })
              .map(({ tag }) => {
                const [ymin, xmin, ymax, xmax] = tag.box2d;
                const boxLeftPct = Math.max(0, Math.min(100, xmin / 10));
                const boxTopPct = Math.max(0, Math.min(100, ymin / 10));
                const boxWidthPct = Math.max(4, Math.min(100 - boxLeftPct, (xmax - xmin) / 10));
                const boxHeightPct = Math.max(4, Math.min(100 - boxTopPct, (ymax - ymin) / 10));
                return (
                  <button
                    key={`${tag.id}_box`}
                    type="button"
                    tabIndex={-1}
                    aria-label={tag.label}
                    className="world-tag-hitbox"
                    style={{
                      left: `${boxLeftPct}%`,
                      top: `${boxTopPct}%`,
                      width: `${boxWidthPct}%`,
                      height: `${boxHeightPct}%`,
                    }}
                    onClick={() => scanner.handleSelectFloatingTag(tag)}
                  />
                );
              })}
            {positionedTags.map(({ tag, leftPct, topPct }) => (
              <button
                key={tag.id}
                type="button"
                tabIndex={scanner.overlaysVisible ? 0 : -1}
                className={`world-tag-pill world-tag-${tag.status}`}
                style={{ left: `${leftPct}%`, top: `${topPct}%` }}
                onClick={() => scanner.handleSelectFloatingTag(tag)}
              >
                <span className="world-tag-title">{tag.label}</span>
                {tag.sublabel && (
                  <span className="world-tag-sublabel">{tag.sublabel}</span>
                )}
              </button>
            ))}
          </div>
        </div>

        <div className="camera-guidance-panel">
          <div className="camera-guidance-row">
            {scanner.capturedPhotos.length > 0 && (
              <div
                className="captured-stills-tray"
                aria-label="Captured pictures of current item"
              >
                {scanner.capturedPhotos.map((shot, idx) => (
                  <div key={shot.id} className="captured-still-thumb">
                    <img
                      src={shot.dataUrl}
                      alt={shot.label}
                      className="captured-still-img"
                    />
                    <span className="captured-still-number" aria-hidden="true">
                      #{idx + 1}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="camera-guidance-copy" role="status" aria-live="polite">
              <p className="camera-guidance-heading">{scanner.guidanceHeading}</p>
              <p className="camera-guidance-text">{scanner.guidanceText}</p>
            </div>
          </div>

          <nav aria-label="Main choices" className="bottom-bar-actions">
            <button
              type="button"
              id="nav-leaderboard-btn"
              className="btn btn-secondary bottom-bar-btn"
              onClick={onViewLeaderboard}
            >
              History List
            </button>
            {onOpenUpload && (
              <button
                type="button"
                id="nav-upload-camera-btn"
                className="btn btn-secondary bottom-bar-btn"
                onClick={onOpenUpload}
              >
                Add Photos
              </button>
            )}
            {proximityStatus === 'allowed' && (
              <button
                type="button"
                id="nav-invite-btn"
                className="btn btn-secondary bottom-bar-btn"
                onClick={onOpenInvite}
              >
                Invite Family
              </button>
            )}
          </nav>
        </div>
      </div>

      {isSheetStage && (
        <div className="scan-padded-sheet stack-md">
          {activeError && (
            <div role="alert" className="status-banner status-error">
              {formatActionableError(activeError)}
            </div>
          )}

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
                label: 'History List',
                variant: 'primary',
                onClick: onViewLeaderboard,
              },
              ...(onOpenUpload
                ? [
                    {
                      id: 'btn-outside-upload',
                      label: 'Add Photos',
                      variant: 'secondary' as const,
                      onClick: onOpenUpload,
                    },
                  ]
                : []),
              ...(onSwitchOrAddHouse
                ? [
                    {
                      id: 'btn-outside-switch-house',
                      label: 'Add House',
                      variant: 'secondary' as const,
                      onClick: onSwitchOrAddHouse,
                    },
                  ]
                : []),
            ]}
          />
        </div>
      )}
    </>
  );
}
