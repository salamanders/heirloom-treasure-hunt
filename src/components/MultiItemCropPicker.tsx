import type { ScoutCandidate } from '../types/treasure';
import { BottomActionBar } from './BottomActionBar';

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
    <>
      <section className="crop-picker-section calm-reveal" aria-labelledby="crop-picker-heading">
        <h1 id="crop-picker-heading">Which Item Do You Want to Look Closer At?</h1>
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
      </section>

      <BottomActionBar
        actions={[
          {
            id: 'btn-crop-keep-looking',
            label: 'None of These — Keep Looking Around',
            variant: 'secondary',
            onClick: onSkipAndKeepLooking,
          },
        ]}
      />
    </>
  );
}
