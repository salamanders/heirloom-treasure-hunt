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
  onLookAround?: () => void;
  onOpenUpload?: () => void;
  onOpenInvite?: () => void;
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
        secondaryBottomActionLabel={onLookAround ? 'Look Around' : undefined}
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

        {houses && houses.length > 1 && onSelectHouse && (
          <nav
            aria-label="Family houses"
            className="house-switcher-actions"
            style={{ marginBlockEnd: '1rem' }}
          >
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

        {onAddAnotherHouse && (
          <div className="section-divider" style={{ marginBlockStart: '1.5rem' }}>
            <button
              type="button"
              id="btn-add-another-house"
              className="btn btn-secondary btn-block"
              onClick={onAddAnotherHouse}
            >
              Add House
            </button>
          </div>
        )}
      </section>

      <BottomActionBar
        actions={[
          ...(onLookAround
            ? [
                {
                  id: 'nav-scan-btn',
                  label: 'Look Around',
                  variant: 'primary' as const,
                  onClick: onLookAround,
                },
              ]
            : []),
          ...(onOpenUpload
            ? [
                {
                  id: 'nav-upload-btn',
                  label: 'Add Photos',
                  variant: (onLookAround ? 'secondary' : 'primary') as 'primary' | 'secondary',
                  onClick: onOpenUpload,
                },
              ]
            : []),
          ...(onOpenInvite
            ? [
                {
                  id: 'nav-invite-btn',
                  label: 'Invite Family',
                  variant: 'secondary' as const,
                  onClick: onOpenInvite,
                },
              ]
            : []),
        ]}
      />
    </>
  );
}
