import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HouseMembership, TreasureRecord, UserProfile } from '../types/treasure';

const mockUser: UserProfile = {
  uid: 'u_test',
  displayName: 'Ben',
  email: 'ben@example.com',
};

const mockHouse: HouseMembership = {
  houseId: 'h_test',
  nickname: 'Grandma Rose House',
  role: 'creator',
  joinedAtIso: '2026-12-26T00:00:00Z',
};

const mockTreasures: TreasureRecord[] = [
  {
    id: 'tr_lamp',
    title: 'Brass Library Lamp',
    eraGuess: '1920s',
    visualSummary: 'Green glass shade on brass base',
    authenticityStatus: 'Likely Authentic Original',
    coolnessScore: 84,
    houseRank: 1,
    heroPhotoUrl: 'https://example.com/lamp.jpg',
    heroPhotoSharpness: 90,
    additionalPhotos: [],
    historicalStory: 'An early electric library lamp.',
    discoveredByUid: 'u_test',
    discoveredByName: 'Ben',
    discoveredAtIso: '2026-12-26T01:00:00Z',
    contributors: [],
    groundingSources: [],
  },
];

const mockState = {
  allOutside: false,
  removeCalls: [] as string[],
};

vi.mock('../services/houseService', () => ({
  createFamilyHouse: vi.fn(),
  getUserHouses: vi.fn(async () => [mockHouse]),
  joinFamilyHouse: vi.fn(),
  removeHouseTreasure: vi.fn(async ({ treasureId }: { treasureId: string }) => {
    mockState.removeCalls.push(treasureId);
  }),
  requestBrowserCoordinates: vi.fn(async () => ({ lat: 37.77, lng: -122.41 })),
  reserveHouseResearchQuota: vi.fn(),
  saveOrMergeHouseTreasure: vi.fn(),
  resolveStartingHouse: vi.fn(async () => ({
    house: mockHouse,
    allOutside: mockState.allOutside,
  })),
  signInWithGoogle: vi.fn(),
  subscribeToAuth: vi.fn((cb: (user: UserProfile | null) => void) => {
    cb(mockUser);
    return () => {};
  }),
  subscribeToHouseTreasures: vi.fn((_houseId: string, cb: (items: TreasureRecord[]) => void) => {
    cb(mockTreasures);
    return () => {};
  }),
}));

vi.mock('../components/CameraHuntView', () => ({
  CameraHuntView: ({
    onViewLeaderboard,
    onSwitchOrAddHouse,
  }: {
    onViewLeaderboard: () => void;
    onSwitchOrAddHouse?: () => void;
  }) => (
    <div data-testid="camera-hunt-mock">
      <button type="button" id="nav-leaderboard-btn" onClick={onViewLeaderboard}>
        History List
      </button>
      {onSwitchOrAddHouse && (
        <button type="button" id="btn-switch-house-mock" onClick={onSwitchOrAddHouse}>
          Switch House
        </button>
      )}
    </div>
  ),
}));

import App from '../App';

async function waitForPopState(action: () => void) {
  await act(async () => {
    const done = new Promise<void>((resolve) => {
      const handler = () => {
        window.removeEventListener('popstate', handler);
        resolve();
      };
      window.addEventListener('popstate', handler);
    });
    action();
    await done;
    await Promise.resolve();
  });
}

describe('App browser history navigation (swipe-right back hierarchy)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    mockState.allOutside = false;
    mockState.removeCalls = [];
    window.history.replaceState(null, '');

    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModalPolyfill(this: HTMLDialogElement) {
        this.setAttribute('open', '');
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function closePolyfill(this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
      };
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function mountApp() {
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it('moves detail -> list -> home on browser back (swipe right)', async () => {
    await mountApp();

    // Starts on home (hunt) at depth 0.
    expect(window.history.state).toMatchObject({ hhNav: true, depth: 0, screen: 'hunt' });
    expect(document.title).toBe('Look Around for Hidden History | Hidden History');

    // Home -> History List
    await act(async () => {
      (container.querySelector('#nav-leaderboard-btn') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 1,
      screen: 'leaderboard',
      treasureId: null,
    });
    expect(container.querySelector('#leaderboard-heading')).toBeTruthy();

    // History List -> Item Detail
    await act(async () => {
      (container.querySelector('#leaderboard-item-1') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 2,
      screen: 'leaderboard',
      treasureId: 'tr_lamp',
    });
    expect(container.querySelector('#story-card-title')?.textContent).toContain(
      'Brass Library Lamp'
    );
    expect(document.title).toBe('Brass Library Lamp | Hidden History');

    // First swipe right (back): Detail -> List
    await waitForPopState(() => window.history.back());
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 1,
      screen: 'leaderboard',
      treasureId: null,
    });
    expect(container.querySelector('#leaderboard-heading')).toBeTruthy();
    expect(container.querySelector('#story-card-title')).toBeNull();
    expect(document.title).toBe("Our Family's Hidden History List | Hidden History");

    // Second swipe right (back): List -> Home
    await waitForPopState(() => window.history.back());
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 0,
      screen: 'hunt',
      treasureId: null,
    });
    expect(container.querySelector('.spa-view-active')).toBeTruthy();
    expect(container.querySelector('#leaderboard-heading')).toBeNull();
    expect(document.title).toBe('Look Around for Hidden History | Hidden History');
  });

  it('keeps in-app History List and Look Around buttons aligned with browser history', async () => {
    await mountApp();

    // Home -> List -> Detail
    await act(async () => {
      (container.querySelector('#nav-leaderboard-btn') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('#leaderboard-item-1') as HTMLButtonElement).click();
    });

    // Tapping in-app "History List" pops back to depth 1 instead of pushing a duplicate entry.
    await waitForPopState(() => {
      (container.querySelector('#btn-story-primary-action') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 1,
      screen: 'leaderboard',
      treasureId: null,
    });

    // Next swipe right goes directly to Home (depth 0), not back to the item.
    await waitForPopState(() => window.history.back());
    expect(window.history.state).toMatchObject({ hhNav: true, depth: 0, screen: 'hunt' });

    // Re-open List -> Detail, then tap "Look Around" to unwind straight to Home (depth 0).
    await act(async () => {
      (container.querySelector('#nav-leaderboard-btn') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('#leaderboard-item-1') as HTMLButtonElement).click();
    });
    await waitForPopState(() => {
      (container.querySelector('#btn-story-secondary-action') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({ hhNav: true, depth: 0, screen: 'hunt' });
  });

  it('returns from detail to list when starting outside 150m on the leaderboard', async () => {
    mockState.allOutside = true;
    await mountApp();

    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 0,
      screen: 'leaderboard',
      treasureId: null,
    });

    await act(async () => {
      (container.querySelector('#leaderboard-item-1') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 1,
      screen: 'leaderboard',
      treasureId: 'tr_lamp',
    });

    await waitForPopState(() => window.history.back());
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 0,
      screen: 'leaderboard',
      treasureId: null,
    });
    expect(container.querySelector('#leaderboard-heading')).toBeTruthy();
  });
});
