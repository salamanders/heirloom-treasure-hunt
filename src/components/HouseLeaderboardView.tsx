import { useState } from 'react';
import type { HouseMembership, TreasureRecord } from '../types/treasure';
import { formatPlainDate, getAuthenticityBadgeClass } from '../services/treasureMerge';
import { BottomActionBar } from './BottomActionBar';
import { TreasureStoryCard } from './TreasureStoryCard';

interface HouseLeaderboardViewProps {
  houseNickname: string;
  treasures: TreasureRecord[];
  houses?: HouseMembership[];
  activeHouseId?: string;
  onSelectHouse?: (house: HouseMembership) => void;
  onAddAnotherHouse?: () => void;
  onRemoveTreasure?: (treasureId: string) => Promise<void>;
  onLookAround: () => void;
  onOpenUpload?: () => void;
  onOpenInvite: () => void;
  selectedTreasureId?: string | null;
  onSelectTreasure?: (treasureId: string) => void;
  onCloseTreasure?: () => void;
}

export function HouseLeaderboardView({
  houseNickname,
  treasures,
  houses,
  activeHouseId,
  onSelectHouse,
  onAddAnotherHouse,
  onRemoveTreasure,
  onLookAround,
  onOpenUpload,
  onOpenInvite,
  selectedTreasureId,
  onSelectTreasure,
  onCloseTreasure,
}: HouseLeaderboardViewProps) {
  const [uncontrolledSelectedId, setUncontrolledSelectedId] = useState<string | null>(null);
  const isControlled = selectedTreasureId !== undefined;
  const activeSelectedId = isControlled ? selectedTreasureId : uncontrolledSelectedId;
  const selectedTreasure = treasures.find((t) => t.id === activeSelectedId) ?? null;

  function selectTreasure(treasureId: string) {
    if (onSelectTreasure) {
      onSelectTreasure(treasureId);
    }
    if (!isControlled) {
      setUncontrolledSelectedId(treasureId);
    }
  }

  function closeTreasure() {
    if (onCloseTreasure) {
      onCloseTreasure();
    }
    if (!isControlled) {
      setUncontrolledSelectedId(null);
    }
  }

  if (selectedTreasure) {
    return (
      <TreasureStoryCard
        treasure={selectedTreasure}
        primaryBottomActionLabel="History List"
        onPrimaryBottomAction={closeTreasure}
        secondaryBottomActionLabel="Look Around"
        onSecondaryBottomAction={onLookAround}
        onRemoveTreasure={
          onRemoveTreasure
            ? async () => {
                await onRemoveTreasure(selectedTreasure.id);
                closeTreasure();
              }
            : undefined
        }
      />
    );
  }

  return (
    <>
      <section className="calm-reveal" aria-labelledby="leaderboard-heading">
        <h1 id="leaderboard-heading">{houseNickname} — Hidden History</h1>

        {((houses && houses.length > 1 && onSelectHouse) || onAddAnotherHouse) && (
          <nav
            aria-label="Family houses"
            className="stack-sm"
            style={{ marginBlockEnd: '1.25rem' }}
          >
            {houses && houses.length > 1 && onSelectHouse && (
              <div className="house-switcher-actions">
                {houses.map((h) => {
                  const isCurrent = h.houseId === activeHouseId;
                  return (
                    <button
                      key={h.houseId}
                      type="button"
                      id={`switch-house-${h.houseId}`}
                      aria-current={isCurrent ? 'true' : undefined}
                      className={`btn ${isCurrent ? 'btn-primary' : 'btn-secondary'} house-switcher-btn`}
                      onClick={() => {
                        if (!isCurrent) {
                          if (!isControlled) {
                            setUncontrolledSelectedId(null);
                          }
                          onSelectHouse(h);
                        }
                      }}
                    >
                      {isCurrent ? `${h.nickname} (Current)` : `Switch to ${h.nickname}`}
                    </button>
                  );
                })}
              </div>
            )}
            {onAddAnotherHouse && (
              <button
                type="button"
                id="btn-add-another-house"
                className="btn btn-secondary btn-block"
                onClick={onAddAnotherHouse}
              >
                Join or Start Another House
              </button>
            )}
          </nav>
        )}

        {treasures.length === 0 ? (
          <div className="status-banner status-info">
            No hidden history items have been saved in this house yet.
          </div>
        ) : (
          <ol className="leaderboard-list">
            {treasures.map((item, idx) => {
              const rank = item.houseRank ?? idx + 1;
              const badgeClass = getAuthenticityBadgeClass(item.authenticityStatus);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    id={`leaderboard-item-${rank}`}
                    className="leaderboard-item-btn"
                    onClick={() => selectTreasure(item.id)}
                  >
                    {item.heroPhotoUrl && (
                      <img
                        src={item.heroPhotoUrl}
                        alt={item.title}
                        className="leaderboard-thumb"
                      />
                    )}
                    <div>
                      <p className="leaderboard-title">
                        <span className="leaderboard-rank">#{rank}</span> {item.title}
                      </p>
                      <span className={badgeClass} style={{ marginBlockEnd: '0.35rem', fontSize: '0.95rem' }}>
                        {item.authenticityStatus}
                      </span>
                      <p className="leaderboard-meta">
                        {item.discoveredByName} · {formatPlainDate(item.discoveredAtIso)}
                      </p>
                    </div>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <BottomActionBar
        actions={[
          {
            id: 'nav-hunt-btn',
            label: 'Look Around',
            variant: 'primary',
            onClick: onLookAround,
          },
          ...(onOpenUpload
            ? [
                {
                  id: 'nav-upload-btn',
                  label: 'Upload Photos',
                  variant: 'secondary' as const,
                  onClick: onOpenUpload,
                },
              ]
            : []),
          {
            id: 'nav-invite-btn',
            label: 'Invite Family',
            variant: 'secondary',
            onClick: onOpenInvite,
          },
        ]}
      />
    </>
  );
}
