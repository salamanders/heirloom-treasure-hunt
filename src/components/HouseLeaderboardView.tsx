import { useState } from 'react';
import type { HouseMembership, HistoryItem } from '../types/history';
import { formatPlainDate, getAuthenticityBadgeClass } from '../services/historyMerge';
import { BottomActionBar } from './BottomActionBar';
import { HistoryStoryCard } from './HistoryStoryCard';

interface HouseLeaderboardViewProps {
  houseNickname: string;
  items: HistoryItem[];
  houses?: HouseMembership[];
  activeHouseId?: string;
  onSelectHouse?: (house: HouseMembership) => void;
  onAddAnotherHouse?: () => void;
  onRemoveItem?: (itemId: string) => Promise<void>;
  onLookAround: () => void;
  onOpenUpload?: () => void;
  onOpenInvite: () => void;
  selectedItemId?: string | null;
  onSelectItem?: (itemId: string) => void;
  onCloseItem?: () => void;
}

export function HouseLeaderboardView({
  houseNickname,
  items,
  houses,
  activeHouseId,
  onSelectHouse,
  onAddAnotherHouse,
  onRemoveItem,
  onLookAround,
  onOpenUpload,
  onOpenInvite,
  selectedItemId,
  onSelectItem,
  onCloseItem,
}: HouseLeaderboardViewProps) {
  const [uncontrolledSelectedId, setUncontrolledSelectedId] = useState<string | null>(null);
  const isControlled = selectedItemId !== undefined;
  const activeSelectedId = isControlled ? selectedItemId : uncontrolledSelectedId;
  const selectedItem = items.find((t) => t.id === activeSelectedId) ?? null;

  function selectItem(itemId: string) {
    if (onSelectItem) {
      onSelectItem(itemId);
    }
    if (!isControlled) {
      setUncontrolledSelectedId(itemId);
    }
  }

  function closeItem() {
    if (onCloseItem) {
      onCloseItem();
    }
    if (!isControlled) {
      setUncontrolledSelectedId(null);
    }
  }

  if (selectedItem) {
    return (
      <HistoryStoryCard
        item={selectedItem}
        primaryBottomActionLabel="History List"
        onPrimaryBottomAction={closeItem}
        secondaryBottomActionLabel="Look Around"
        onSecondaryBottomAction={onLookAround}
        onRemoveItem={
          onRemoveItem
            ? async () => {
                await onRemoveItem(selectedItem.id);
                closeItem();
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

        {items.length === 0 ? (
          <div className="status-banner status-info">
            No hidden history items have been saved in this house yet.
          </div>
        ) : (
          <ol className="leaderboard-list">
            {items.map((item, idx) => {
              const rank = item.houseRank ?? idx + 1;
              const badgeClass = getAuthenticityBadgeClass(item.authenticityStatus);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    id={`leaderboard-item-${rank}`}
                    className="leaderboard-item-btn"
                    onClick={() => selectItem(item.id)}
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
            id: 'nav-scan-btn',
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
