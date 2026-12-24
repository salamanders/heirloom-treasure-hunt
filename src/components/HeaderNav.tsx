import type { AppScreen, HouseMembership } from '../types/treasure';

interface HeaderNavProps {
  currentScreen: AppScreen;
  activeHouse: HouseMembership | null;
  onNavigate: (screen: AppScreen) => void;
  onOpenInvite: () => void;
}

export function HeaderNav({
  currentScreen,
  activeHouse,
  onNavigate,
  onOpenInvite,
}: HeaderNavProps) {
  const isCompactHunt = currentScreen === 'hunt' && Boolean(activeHouse);

  if (isCompactHunt) {
    return (
      <header className="top-header top-header-compact">
        <a href="#main-content" className="skip-link">
          Skip to main screen
        </a>
        <nav aria-label="Main choices" className="primary-nav primary-nav-compact">
          <button
            type="button"
            id="nav-leaderboard-btn"
            className="btn btn-nav btn-nav-compact"
            onClick={() => onNavigate('leaderboard')}
          >
            Our Family&apos;s Treasure List
          </button>
          <button
            type="button"
            id="nav-invite-btn"
            className="btn btn-nav btn-nav-compact"
            onClick={onOpenInvite}
          >
            Invite Family
          </button>
        </nav>
      </header>
    );
  }

  return (
    <header className="top-header">
      <a href="#main-content" className="skip-link">
        Skip to main screen
      </a>
      <div className="top-header-inner">
        <div className="brand-row">
          <p className="brand-title">Family Heirloom Treasure Hunt</p>
          {activeHouse && (
            <p className="active-house-label">{activeHouse.nickname}</p>
          )}
        </div>

        {activeHouse && (
          <nav aria-label="Main choices" className="primary-nav">
            <button
              type="button"
              id="nav-hunt-btn"
              className="btn btn-nav"
              onClick={() => onNavigate('hunt')}
            >
              Look Around for Treasures
            </button>
            <button
              type="button"
              id="nav-leaderboard-btn"
              className="btn btn-nav"
              aria-current={currentScreen === 'leaderboard' ? 'page' : undefined}
              onClick={() => onNavigate('leaderboard')}
            >
              Our Family&apos;s Treasure List
            </button>
            <button
              type="button"
              id="nav-invite-btn"
              className="btn btn-nav"
              onClick={onOpenInvite}
            >
              Invite Family to This House
            </button>
          </nav>
        )}
      </div>
    </header>
  );
}
