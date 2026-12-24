import type { TreasureRecord } from '../types/treasure';
import {
  formatPlainDate,
  getAuthenticityBadgeClass,
  isKeepableAdditionalPhoto,
} from '../services/treasureMerge';

interface TreasureStoryCardProps {
  treasure: TreasureRecord;
  primaryBottomActionLabel: string;
  onPrimaryBottomAction: () => void;
}

export function TreasureStoryCard({
  treasure,
  primaryBottomActionLabel,
  onPrimaryBottomAction,
}: TreasureStoryCardProps) {
  const paragraphs = treasure.historicalStory
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const crispAdditionalPhotos = treasure.additionalPhotos.filter((photo) =>
    isKeepableAdditionalPhoto(photo.sharpness, treasure.heroPhotoSharpness, photo.isDetail)
  );

  const scoreLine = `${treasure.houseRank ? `Ranked #${treasure.houseRank} — ` : ''}${treasure.coolnessScore} Coolness Points`;

  return (
    <>
      <article
        className="ledger-card calm-reveal"
        aria-labelledby="story-card-title"
        style={{ marginBlockEnd: '6.5rem' }}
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

        <div className="score-callout">
          <p className="score-number-line" style={{ margin: 0 }}>
            {scoreLine}
          </p>
        </div>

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

        {treasure.groundingSources.length > 0 && (
          <div style={{ marginBlockStart: '1rem' }}>
            <h3>Historical References</h3>
            <ul className="sources-list">
              {treasure.groundingSources.map((src) => (
                <li key={src.url}>
                  <a href={src.url} target="_blank" rel="noreferrer">
                    {src.title}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </article>

      <div className="sticky-bottom-bar">
        <div className="sticky-bottom-inner">
          <button
            type="button"
            id="btn-story-primary-action"
            className="btn btn-primary btn-block"
            onClick={onPrimaryBottomAction}
          >
            {primaryBottomActionLabel}
          </button>
        </div>
      </div>
    </>
  );
}
