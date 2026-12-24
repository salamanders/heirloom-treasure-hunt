import type { ScoutCandidate } from '../types/treasure';

interface MultiItemCropPickerProps {
  candidates: ScoutCandidate[];
  onSelectCandidate: (candidate: ScoutCandidate) => void;
  onSkipAndKeepLooking: () => void;
}

export function MultiItemCropPicker({
  candidates,
  onSelectCandidate,
  onSkipAndKeepLooking,
}: MultiItemCropPickerProps) {
  return (
    <section className="ledger-card calm-reveal" aria-labelledby="crop-picker-heading">
      <h2 id="crop-picker-heading">Which Item Do You Want to Look Closer At?</h2>
      <p>
        We spotted several interesting things at once. Touch the big picture of
        the one you are curious about—no tiny boxes to aim for.
      </p>

      <div className="crop-picker-grid">
        {candidates.map((candidate) => (
          <button
            key={candidate.id}
            type="button"
            id={`crop-card-${candidate.id}`}
            className="crop-choice-button"
            onClick={() => onSelectCandidate(candidate)}
          >
            {candidate.cropDataUrl && (
              <img
                src={candidate.cropDataUrl}
                alt={`Cropped picture of ${candidate.label}`}
                className="crop-choice-photo"
              />
            )}
            <span className="crop-choice-label">{candidate.label}</span>
            <span className="crop-choice-reason">{candidate.interestReason}</span>
          </button>
        ))}
      </div>

      <button
        type="button"
        id="btn-crop-keep-looking"
        className="btn btn-secondary btn-block"
        onClick={onSkipAndKeepLooking}
      >
        None of These — Keep Looking Around
      </button>
    </section>
  );
}
