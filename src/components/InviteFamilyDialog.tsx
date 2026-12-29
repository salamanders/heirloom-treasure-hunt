import { useEffect, useRef, useState } from 'react';
import type { HouseMembership } from '../types/history';
import {
  fetchHouseInviteCode,
  mergeTwoFamilyHouses,
  requestBrowserCoordinates,
} from '../services/houseService';
import { logClientError } from '../services/clientLogger';
import {
  formatActionableError,
  toActionableError,
  type ActionableError,
} from '../services/plainErrors';

interface InviteFamilyDialogProps {
  open: boolean;
  house: HouseMembership | null;
  returnLabel?: string;
  onClose: () => void;
  onHouseUpdated: (nextHouse: HouseMembership) => void;
}

export function InviteFamilyDialog({
  open,
  house,
  returnLabel = 'Back to List',
  onClose,
  onHouseUpdated,
}: InviteFamilyDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [loadingCode, setLoadingCode] = useState(false);
  const [codeError, setCodeError] = useState<ActionableError | null>(null);

  const [currentCodeInput, setCurrentCodeInput] = useState('');
  const [otherCodeInput, setOtherCodeInput] = useState('');
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<ActionableError | null>(null);
  const [mergeSuccess, setMergeSuccess] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fetch the encrypted 6-digit invite code from the server (within 150m) after reloads.
  useEffect(() => {
    if (!open || !house || house.sixDigitCode) {
      return;
    }

    let active = true;
    setLoadingCode(true);
    setCodeError(null);

    (async () => {
      try {
        const coords = await requestBrowserCoordinates();
        const sixDigitCode = await fetchHouseInviteCode(house.houseId, coords);
        if (!active) return;
        onHouseUpdated({ ...house, sixDigitCode });
      } catch (err) {
        if (!active) return;
        logClientError('fetchHouseInviteCode', err, { houseId: house.houseId });
        setCodeError(
          toActionableError(err, {
            whatHappened: 'Could not load the six-digit house code right now.',
            howToFix: 'Please make sure you are inside the house and try again.',
          })
        );
      } finally {
        if (active) setLoadingCode(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [house, onHouseUpdated, open]);

  useEffect(() => {
    if (house?.sixDigitCode && !currentCodeInput) {
      setCurrentCodeInput(house.sixDigitCode);
    }
  }, [currentCodeInput, house?.sixDigitCode]);

  const displayCode = house?.sixDigitCode
    ? `${house.sixDigitCode.slice(0, 3)} ${house.sixDigitCode.slice(3)}`
    : loadingCode
      ? 'Loading...'
      : 'Unavailable right now';

  async function handleMergeSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!house) return;
    setMergeBusy(true);
    setMergeError(null);
    setMergeSuccess(null);

    try {
      const coords = await requestBrowserCoordinates();
      const mergedHouse = await mergeTwoFamilyHouses({
        currentHouseId: house.houseId,
        currentHouseCode: currentCodeInput,
        otherHouseCode: otherCodeInput,
        coords,
      });
      onHouseUpdated(mergedHouse);
      setCurrentCodeInput(mergedHouse.sixDigitCode ?? '');
      setOtherCodeInput('');
      setMergeSuccess(`Both houses are now combined under ${mergedHouse.nickname}.`);
    } catch (err) {
      logClientError('mergeFamilyHouses', err, { houseId: house.houseId });
      setMergeError(
        toActionableError(err, {
          whatHappened: 'Could not combine those two houses.',
          howToFix: 'Please check both six-digit codes and try again while inside the house.',
        })
      );
    } finally {
      setMergeBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      id="invite-family-dialog"
      className="family-dialog"
      aria-labelledby="invite-dialog-title"
      onClose={() => {
        if (dialogRef.current) {
          dialogRef.current.returnValue = '';
        }
        setMergeError(null);
        setMergeSuccess(null);
        onClose();
      }}
    >
      <h1 id="invite-dialog-title">Invite Family to {house?.nickname ?? 'This House'}</h1>
      <p>
        Have your family member open this page while standing inside or right
        next to the house (within 150 meters) and enter these six numbers:
      </p>

      <div
        className="big-code-display"
        aria-label={`Six-digit code ${house?.sixDigitCode?.split('').join(' ') ?? 'unavailable'}`}
      >
        {displayCode}
      </div>

      {codeError && (
        <div role="alert" className="status-banner status-error">
          {formatActionableError(codeError)}
        </div>
      )}

      <p className="field-hint">
        For privacy, neighbors down the street cannot join or view your family
        hidden history list even if they guess a street address.
      </p>

      {house && (
        <details style={{ marginBlockStart: '1.25rem' }}>
          <summary style={{ cursor: 'pointer', fontWeight: 700, fontSize: '1.1rem' }}>
            Did two family members create two separate houses? Combine them
          </summary>

          <form onSubmit={(e) => void handleMergeSubmit(e)} style={{ marginBlockStart: '0.9rem' }}>
            <p className="field-hint" style={{ marginBlockEnd: '0.9rem' }}>
              To keep your family vault private, combining requires <strong>both</strong> six-digit
              passcodes while standing inside the house (within 150 meters).
            </p>

            <div className="field-group">
              <label htmlFor="merge-current-code">Six-Digit Code for This House</label>
              <input
                id="merge-current-code"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                className="text-input code-input"
                value={currentCodeInput}
                onChange={(e) => setCurrentCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                required
              />
            </div>

            <div className="field-group">
              <label htmlFor="merge-other-code">Six-Digit Code for the Other House</label>
              <input
                id="merge-other-code"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                className="text-input code-input"
                value={otherCodeInput}
                onChange={(e) => setOtherCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                required
              />
            </div>

            {mergeError && (
              <div role="alert" className="status-banner status-error">
                {formatActionableError(mergeError)}
              </div>
            )}

            {mergeSuccess && (
              <div role="status" className="status-banner status-good">
                {mergeSuccess}
              </div>
            )}

            <button
              type="submit"
              id="btn-merge-houses"
              className="btn btn-secondary btn-block"
              disabled={mergeBusy || currentCodeInput.length !== 6 || otherCodeInput.length !== 6}
            >
              {mergeBusy ? 'Combining Houses...' : 'Combine Both Houses'}
            </button>
          </form>
        </details>
      )}

      <form method="dialog" style={{ marginBlockStart: '1.15rem' }}>
        <button
          type="submit"
          id="btn-close-invite-dialog"
          className="btn btn-primary btn-block"
        >
          {returnLabel}
        </button>
      </form>
    </dialog>
  );
}
