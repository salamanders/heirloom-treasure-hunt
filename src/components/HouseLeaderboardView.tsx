import { useState } from 'react';
import type { TreasureRecord } from '../types/treasure';
import { formatPlainDate, getAuthenticityBadgeClass } from '../services/treasureMerge';
import { BottomActionBar } from './BottomActionBar';
import { TreasureStoryCard } from './TreasureStoryCard';

interface HouseLeaderboardViewProps {
  houseNickname: string;
  treasures: TreasureRecord[];
  onRemoveTreasure?: (treasureId: string) => Promise<void>;
  onLookAround: () => void;
  onOpenInvite: () => void;
}

export function HouseLeaderboardView({
  houseNickname,
  treasures,
  onRemoveTreasure,
  onLookAround,
  onOpenInvite,
}: HouseLeaderboardViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedTreasure = treasures.find((t) => t.id === selectedId) ?? null;

  if (selectedTreasure) {
    return (
      <TreasureStoryCard
        treasure={selectedTreasure}
        primaryBottomActionLabel="Back to Our Family's Hidden History List"
        onPrimaryBottomAction={() => setSelectedId(null)}
        secondaryBottomActionLabel="Look Around for Hidden History"
        onSecondaryBottomAction={onLookAround}
        onRemoveTreasure={
          onRemoveTreasure
            ? async () => {
                await onRemoveTreasure(selectedTreasure.id);
                setSelectedId(null);
              }
            : undefined
        }
      />
    );
  }

  return (
    <>
      <section className="calm-reveal" aria-labelledby="leaderboard-heading">
        <h1 id="leaderboard-heading">Our Family&apos;s Hidden History List</h1>
        <p>
          Ranked hidden history items inside <strong>{houseNickname}</strong>. Touch any
          item below to read its story.
        </p>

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
                    onClick={() => setSelectedId(item.id)}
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
                        Found by {item.discoveredByName} on{' '}
                        {formatPlainDate(item.discoveredAtIso)}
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
            label: 'Look Around for Hidden History',
            variant: 'primary',
            onClick: onLookAround,
          },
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
