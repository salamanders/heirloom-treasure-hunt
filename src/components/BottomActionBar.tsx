export interface BottomAction {
  id: string;
  label: string;
  variant?: 'primary' | 'secondary';
  onClick: () => void;
}

interface BottomActionBarProps {
  ariaLabel?: string;
  actions: BottomAction[];
}

export function BottomActionBar({
  ariaLabel = 'Main choices',
  actions,
}: BottomActionBarProps) {
  return (
    <div className="sticky-bottom-bar">
      <nav aria-label={ariaLabel} className="sticky-bottom-inner bottom-bar-actions">
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            id={action.id}
            className={`btn ${
              action.variant === 'primary' ? 'btn-primary' : 'btn-secondary'
            } bottom-bar-btn`}
            onClick={action.onClick}
          >
            {action.label}
          </button>
        ))}
      </nav>
    </div>
  );
}
