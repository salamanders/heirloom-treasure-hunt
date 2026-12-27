import { useRef, useState } from 'react';
import type { HistoryItem } from '../types/history';
import {
  MAX_ADDITIONAL_PHOTOS,
  formatPlainDate,
  getAuthenticityBadgeClass,
  sanitizeGroundingSources,
} from '../services/historyMerge';
import { logClientError } from '../services/clientLogger';
import {
  formatActionableError,
  toActionableError,
  type ActionableError,
} from '../services/plainErrors';
import { BottomActionBar, type BottomAction } from './BottomActionBar';

interface HistoryStoryCardProps {
  item: HistoryItem;
  primaryBottomActionLabel: string;
  onPrimaryBottomAction: () => void;
  secondaryBottomActionLabel?: string;
  onSecondaryBottomAction?: () => void;
  onRemoveItem?: () => Promise<void>;
}

export function HistoryStoryCard({
  item,
  primaryBottomActionLabel,
  onPrimaryBottomAction,
  secondaryBottomActionLabel,
  onSecondaryBottomAction,
  onRemoveItem,
}: HistoryStoryCardProps) {
  const confirmDialogRef = useRef<HTMLDialogElement>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<ActionableError | null>(null);

  const paragraphs = item.historicalStory
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const crispAdditionalPhotos = item.additionalPhotos.slice(0, MAX_ADDITIONAL_PHOTOS);

  const actions: BottomAction[] = [
    {
      id: 'btn-story-primary-action',
      label: primaryBottomActionLabel,
      variant: 'primary',
      onClick: onPrimaryBottomAction,
    },
    ...(secondaryBottomActionLabel && onSecondaryBottomAction
      ? [
          {
            id: 'btn-story-secondary-action',
            label: secondaryBottomActionLabel,
            variant: 'secondary' as const,
            onClick: onSecondaryBottomAction,
          },
        ]
      : []),
  ];

  async function handleConfirmRemove() {
    if (!onRemoveItem || removing) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      await onRemoveItem();
      confirmDialogRef.current?.close();
    } catch (err) {
      logClientError('removeHouseItem', err, { itemId: item.id });
      setRemoveError(
        toActionableError(err, {
          whatHappened: 'Could not remove this item right now.',
          howToFix: 'Please check your connection and try again.',
        })
      );
    } finally {
      setRemoving(false);
    }
  }

  return (
    <>
      <article
        className="calm-reveal"
        aria-labelledby="story-card-title"
      >
        <div className="story-badge-row">
          <span className={getAuthenticityBadgeClass(item.authenticityStatus)}>
            {item.authenticityStatus}
          </span>
          {item.eraGuess && (
            <span className="field-hint">{item.eraGuess}</span>
          )}
        </div>

        <h1 id="story-card-title">
          {item.houseRank ? (
            <>
              <span className="leaderboard-rank">#{item.houseRank}</span>{' '}
            </>
          ) : null}
          {item.title}
        </h1>

        {item.heroPhotoUrl && (
          <img
            src={item.heroPhotoUrl}
            alt={item.title}
            className="hero-photo"
          />
        )}

        {paragraphs.map((para, idx) => (
          <p key={idx}>{para}</p>
        ))}

        {crispAdditionalPhotos.length > 0 && (
          <div style={{ marginBlockEnd: '1.25rem' }}>
            <h3>More Pictures of This Item</h3>
            <div className="stack-sm">
              {crispAdditionalPhotos.map((photo, idx) => (
                <img
                  key={`${photo.url}_${idx}`}
                  src={photo.url}
                  alt={`Additional view of ${item.title}`}
                  className="hero-photo"
                  style={{ maxBlockSize: '15rem', marginBlockEnd: 0 }}
                />
              ))}
            </div>
          </div>
        )}

        <p className="field-hint">
          First discovered by <strong>{item.discoveredByName}</strong> on{' '}
          {formatPlainDate(item.discoveredAtIso)}.
        </p>

        {item.contributors.length > 1 && (
          <p className="field-hint">
            Also checked by:{' '}
            {item.contributors
              .filter((c) => c.uid !== item.discoveredByUid)
              .map((c) => `${c.name} (${c.note})`)
              .join('; ')}
            .
          </p>
        )}

        {(() => {
          const safeSources = sanitizeGroundingSources(item.groundingSources, 10);
          if (safeSources.length === 0) return null;
          return (
            <div style={{ marginBlockStart: '1rem' }}>
              <h3>Historical References</h3>
              <ul className="sources-list">
                {safeSources.map((src) => (
                  <li key={src.url}>
                    <a href={src.url} target="_blank" rel="noreferrer">
                      {src.title}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          );
        })()}

        {onRemoveItem && (
          <div className="section-divider" style={{ marginBlockStart: '1.5rem' }}>
            <button
              type="button"
              id="btn-open-remove-dialog"
              className="btn btn-danger-outline btn-block"
              onClick={() => {
                setRemoveError(null);
                confirmDialogRef.current?.showModal();
              }}
            >
              Remove This Item From Our List
            </button>
          </div>
        )}
      </article>

      {onRemoveItem && (
        <dialog
          ref={confirmDialogRef}
          id="remove-item-dialog"
          className="family-dialog"
          aria-labelledby="remove-dialog-title"
          onCancel={(e) => {
            if (removing) {
              e.preventDefault();
            }
          }}
          onClose={() => {
            if (confirmDialogRef.current) {
              confirmDialogRef.current.returnValue = '';
            }
            setRemoveError(null);
          }}
        >
          <h1 id="remove-dialog-title">Remove {item.title}?</h1>
          <p>
            This will permanently remove this item and its pictures from your
            family&apos;s hidden history list.
          </p>

          {removeError && (
            <div role="alert" className="status-banner status-error">
              {formatActionableError(removeError)}
            </div>
          )}

          <div className="stack-sm" style={{ marginBlockStart: '1.15rem' }}>
            <form method="dialog">
              <button
                type="submit"
                id="btn-keep-item"
                value="keep"
                className="btn btn-secondary btn-block"
                disabled={removing}
              >
                Keep This Item
              </button>
            </form>
            <button
              type="button"
              id="btn-confirm-remove-item"
              className="btn btn-danger btn-block"
              disabled={removing}
              onClick={() => void handleConfirmRemove()}
            >
              {removing ? 'Removing This Item...' : 'Yes, Remove This Item'}
            </button>
          </div>
        </dialog>
      )}

      <BottomActionBar actions={actions} />
    </>
  );
}
