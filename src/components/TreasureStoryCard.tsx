import { useRef, useState } from 'react';
import type { TreasureRecord } from '../types/treasure';
import {
  MAX_ADDITIONAL_PHOTOS,
  formatPlainDate,
  getAuthenticityBadgeClass,
  sanitizeGroundingSources,
} from '../services/treasureMerge';
import { logClientError } from '../services/clientLogger';
import { toPlainEnglishError } from '../services/plainErrors';
import { BottomActionBar, type BottomAction } from './BottomActionBar';

interface TreasureStoryCardProps {
  treasure: TreasureRecord;
  primaryBottomActionLabel: string;
  onPrimaryBottomAction: () => void;
  secondaryBottomActionLabel?: string;
  onSecondaryBottomAction?: () => void;
  onRemoveTreasure?: () => Promise<void>;
}

export function TreasureStoryCard({
  treasure,
  primaryBottomActionLabel,
  onPrimaryBottomAction,
  secondaryBottomActionLabel,
  onSecondaryBottomAction,
  onRemoveTreasure,
}: TreasureStoryCardProps) {
  const confirmDialogRef = useRef<HTMLDialogElement>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  const paragraphs = treasure.historicalStory
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const crispAdditionalPhotos = treasure.additionalPhotos.slice(0, MAX_ADDITIONAL_PHOTOS);

  const scoreLabel =
    treasure.coolnessScore > 0
      ? `${treasure.coolnessScore} Coolness Points`
      : 'Still checking score';
  const scoreLine = `${treasure.houseRank ? `Ranked #${treasure.houseRank} — ` : ''}${scoreLabel}`;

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
    if (!onRemoveTreasure || removing) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      await onRemoveTreasure();
      confirmDialogRef.current?.close();
    } catch (err) {
      logClientError('removeHouseTreasure', err, { treasureId: treasure.id });
      setRemoveError(
        toPlainEnglishError(err, 'Could not remove this item right now. Please try again.')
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
        {treasure.mergedNotice && (
          <div role="status" className="status-banner status-good">
            {treasure.mergedNotice}
          </div>
        )}

        <span className={getAuthenticityBadgeClass(treasure.authenticityStatus)}>
          {treasure.authenticityStatus}
        </span>

        <h1 id="story-card-title">{treasure.title}</h1>
        <p className="field-hint" style={{ marginBlockEnd: '1rem' }}>
          Estimated era: <strong>{treasure.eraGuess}</strong>
        </p>

        {treasure.heroPhotoUrl && (
          <img
            src={treasure.heroPhotoUrl}
            alt={treasure.title}
            className="hero-photo"
          />
        )}

        <p className="score-number-line">{scoreLine}</p>

        <h2>History of This Item</h2>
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
                  alt={`Additional picture of ${treasure.title}`}
                  className="hero-photo"
                  style={{ maxBlockSize: '15rem', marginBlockEnd: 0 }}
                />
              ))}
            </div>
          </div>
        )}

        <p className="field-hint">
          First discovered by <strong>{treasure.discoveredByName}</strong> on{' '}
          {formatPlainDate(treasure.discoveredAtIso)}.
        </p>

        {treasure.contributors.length > 1 && (
          <p className="field-hint">
            Also checked by:{' '}
            {treasure.contributors
              .filter((c) => c.uid !== treasure.discoveredByUid)
              .map((c) => `${c.name} (${c.note})`)
              .join('; ')}
            .
          </p>
        )}

        {(() => {
          const safeSources = sanitizeGroundingSources(treasure.groundingSources, 10);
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

        {onRemoveTreasure && (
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

      {onRemoveTreasure && (
        <dialog
          ref={confirmDialogRef}
          id="remove-treasure-dialog"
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
          <h1 id="remove-dialog-title">Remove {treasure.title}?</h1>
          <p>
            This will permanently remove this item and its pictures from your
            family&apos;s treasure list.
          </p>

          {removeError && (
            <div role="alert" className="status-banner status-error">
              {removeError}
            </div>
          )}

          <div className="stack-sm" style={{ marginBlockStart: '1.15rem' }}>
            <form method="dialog">
              <button
                type="submit"
                id="btn-keep-treasure"
                value="keep"
                className="btn btn-secondary btn-block"
                disabled={removing}
                autoFocus
              >
                Keep This Item
              </button>
            </form>
            <button
              type="button"
              id="btn-confirm-remove-treasure"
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
