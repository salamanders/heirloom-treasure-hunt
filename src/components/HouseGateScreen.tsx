import { useState, type FormEvent } from 'react';
import type { HouseMembership, UserProfile } from '../types/treasure';
import { formatActionableError, type ActionableError } from '../services/plainErrors';

interface HouseGateScreenProps {
  user: UserProfile;
  busy: boolean;
  errorMessage: ActionableError | null;
  existingHouses?: HouseMembership[];
  activeHouse?: HouseMembership | null;
  onSelectExistingHouse?: (house: HouseMembership) => void;
  onCancel?: () => void;
  onJoinHouse: (sixDigitCode: string) => void;
  onCreateHouse: (nickname: string) => void;
}

export function HouseGateScreen({
  user,
  busy,
  errorMessage,
  existingHouses,
  activeHouse,
  onSelectExistingHouse,
  onCancel,
  onJoinHouse,
  onCreateHouse,
}: HouseGateScreenProps) {
  const [joinCode, setJoinCode] = useState('');
  const [houseNickname, setHouseNickname] = useState('');
  const [formHint, setFormHint] = useState<string | null>(null);

  function handleJoinSubmit(e: FormEvent) {
    e.preventDefault();
    const digits = joinCode.replace(/\D/g, '');
    if (digits.length !== 6) {
      setFormHint('Please enter all six numbers of the family house code.');
      return;
    }
    setFormHint(null);
    onJoinHouse(digits);
  }

  function handleCreateSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = houseNickname.trim();
    if (trimmed.length < 2) {
      setFormHint("Please type a short family name, like Grandma Rose's House.");
      return;
    }
    setFormHint(null);
    onCreateHouse(trimmed);
  }

  return (
    <div className="stack-md">
      <section>
        <h1>Join or Start Your Family&apos;s House</h1>
        <p>
          Signed in as <strong>{user.displayName}</strong>.
        </p>

        {onCancel && activeHouse && (
          <button
            type="button"
            id="btn-cancel-house-gate"
            className="btn btn-secondary btn-block"
            style={{ marginBlockEnd: '0.75rem' }}
            disabled={busy}
            onClick={onCancel}
          >
            Back to {activeHouse.nickname}
          </button>
        )}

        {(errorMessage || formHint) && (
          <div role="alert" className="status-banner status-error">
            {errorMessage ? formatActionableError(errorMessage) : formHint}
          </div>
        )}
      </section>

      {existingHouses && existingHouses.length > 1 && onSelectExistingHouse && (
        <section className="section-divider" aria-labelledby="your-houses-heading">
          <h2 id="your-houses-heading">Your Family Houses</h2>
          <div className="stack-sm">
            {existingHouses.map((h) => (
              <button
                key={h.houseId}
                type="button"
                id={`open-house-${h.houseId}`}
                className="btn btn-secondary btn-block"
                disabled={busy}
                onClick={() => onSelectExistingHouse(h)}
              >
                Open {h.nickname}
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="section-divider">
        <form onSubmit={handleJoinSubmit} aria-labelledby="join-house-heading">
          <h2 id="join-house-heading">Join With a Six-Digit House Code</h2>
          <p className="field-hint" id="join-code-help">
            Ask the family member who started Hidden History for the six
            numbers shown on their screen. Your phone must be within 150 meters
            of the house.
          </p>

          <div className="field-group" style={{ marginBlockStart: '0.75rem' }}>
            <label htmlFor="house-code-input">Six-digit family code</label>
            <input
              id="house-code-input"
              name="sixDigitCode"
              type="text"
              inputMode="numeric"
              pattern="\d{6}"
              maxLength={6}
              autoComplete="one-time-code"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="done"
              className="text-input code-input"
              aria-describedby="join-code-help"
              placeholder="000000"
              value={joinCode}
              onChange={(e) => {
                setJoinCode(e.target.value.replace(/\D/g, '').slice(0, 6));
                setFormHint(null);
              }}
            />
          </div>

          <button
            type="submit"
            id="btn-join-house"
            className="btn btn-primary btn-block"
            disabled={busy}
          >
            {busy ? 'Checking Code and Distance...' : 'Join This Family House'}
          </button>
        </form>
      </section>

      <section className="section-divider">
        <form onSubmit={handleCreateSubmit} aria-labelledby="create-house-heading">
          <h2 id="create-house-heading">Start a New Family House</h2>
          <p className="field-hint" id="create-house-help">
            Do <strong>not</strong> type your street address. Use a warm family
            nickname instead so nothing private is stored in plain text.
          </p>

          <div className="field-group" style={{ marginBlockStart: '0.75rem' }}>
            <label htmlFor="house-nickname-input">Short family name for this house</label>
            <input
              id="house-nickname-input"
              name="nickname"
              type="text"
              maxLength={60}
              className="text-input"
              aria-describedby="create-house-help"
              placeholder="Grandma Rose's House"
              value={houseNickname}
              onChange={(e) => {
                setHouseNickname(e.target.value);
                setFormHint(null);
              }}
            />
          </div>

          <button
            type="submit"
            id="btn-create-house"
            className="btn btn-secondary btn-block"
            disabled={busy}
          >
            {busy ? 'Creating Private Family House...' : 'Create This Family House'}
          </button>
        </form>
      </section>
    </div>
  );
}
