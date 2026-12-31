import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HouseMembership, HistoryItem, UserProfile } from '../types/history';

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

const mockItems: HistoryItem[] = [
  {
    id: 'tr_lamp',
    title: 'Brass Library Lamp',
    eraGuess: '1920s',
    visualSummary: 'Green glass shade on brass base',
    authenticityStatus: 'Likely Authentic Original',
    historyScore: 84,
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
  matchedByGps: true,
  allOutside: false,
  hasFewItems: false,
  removeCalls: [] as string[],
};

vi.mock('../services/houseService', async () => {
  const actual = await vi.importActual<typeof import('../services/houseService')>(
    '../services/houseService'
  );
  return {
    ...actual,
    createFamilyHouse: vi.fn(),
    getUserHouses: vi.fn(async () => [mockHouse]),
    houseHasFewItems: vi.fn(async () => mockState.hasFewItems),
    joinFamilyHouse: vi.fn(),
    removeHouseItem: vi.fn(async ({ itemId }: { itemId: string }) => {
      mockState.removeCalls.push(itemId);
    }),
    requestBrowserCoordinates: vi.fn(async () => ({ lat: 37.77, lng: -122.41 })),
    reserveHouseResearchQuota: vi.fn(),
    saveOrMergeHouseItem: vi.fn(),
    resolveStartingHouse: vi.fn(async () => ({
      house: mockHouse,
      matchedByGps: mockState.matchedByGps,
      allOutside: mockState.allOutside,
    })),
    signInWithGoogle: vi.fn(),
    subscribeToAuth: vi.fn((cb: (user: UserProfile | null) => void) => {
      cb(mockUser);
      return () => {};
    }),
    subscribeToHouseItems: vi.fn((_houseId: string, cb: (items: HistoryItem[]) => void) => {
      cb(mockItems);
      return () => {};
    }),
  };
});

vi.mock('../components/CameraScanView', () => ({
  CameraScanView: ({
    house,
    onViewLeaderboard,
    onProximityChange,
  }: {
    house: HouseMembership;
    onViewLeaderboard: () => void;
    onProximityChange?: (houseId: string, inRange: boolean) => void;
  }) => {
    useEffect(() => {
      onProximityChange?.(house.houseId, !mockState.allOutside);
    }, [house.houseId, onProximityChange]);
    return (
      <div data-testid="camera-scan-mock">
        <button type="button" id="nav-leaderboard-btn" onClick={onViewLeaderboard}>
          History List
        </button>
      </div>
    );
  },
}));

import { resolveStartingHouse } from '../services/houseService';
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

describe('List-first home, <5-item scanner shortcut, and swipe-right back hierarchy', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    mockState.matchedByGps = true;
    mockState.allOutside = false;
    mockState.hasFewItems = false;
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
      await Promise.resolve();
    });
  }

  it('shortcuts straight to Camera inside 150m with <5 items, with History List behind it for swipe-right', async () => {
    mockState.hasFewItems = true;
    await mountApp();

    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 1,
      screen: 'scan',
      itemId: null,
    });
    expect(container.querySelector('.spa-view-active')).toBeTruthy();

    // Swiping right from Camera returns to History List (depth 0).
    await waitForPopState(() => window.history.back());
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 0,
      screen: 'leaderboard',
      itemId: null,
    });
    expect(container.querySelector('#leaderboard-heading')).toBeTruthy();

    // Opening Camera from List and tapping "History List" pops cleanly back to depth 0.
    await act(async () => {
      (container.querySelector('#nav-scan-btn') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({ hhNav: true, depth: 1, screen: 'scan' });
    await waitForPopState(() => {
      (container.querySelector('#nav-leaderboard-btn') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({ hhNav: true, depth: 0, screen: 'leaderboard' });
  });

  it('opens on History List with 5+ items and always returns to List from Detail or Camera', async () => {
    vi.mocked(resolveStartingHouse).mockClear();
    mockState.hasFewItems = false;
    await mountApp();

    // Skips blocking GPS check when the single house already has 5+ items.
    expect(resolveStartingHouse).not.toHaveBeenCalled();

    // Home is History List at depth 0.
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 0,
      screen: 'leaderboard',
      itemId: null,
    });
    expect(container.querySelector('#leaderboard-heading')).toBeTruthy();

    // List -> Detail -> swipe right -> List
    await act(async () => {
      (container.querySelector('#leaderboard-item-1') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 1,
      screen: 'leaderboard',
      itemId: 'tr_lamp',
    });
    expect(document.title).toBe('Brass Library Lamp | Hidden History');

    await waitForPopState(() => window.history.back());
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 0,
      screen: 'leaderboard',
      itemId: null,
    });

    // List -> Detail -> "Look Around" (replaces Detail with Camera) -> swipe right -> List (not Detail)
    await act(async () => {
      (container.querySelector('#leaderboard-item-1') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('#btn-story-secondary-action') as HTMLButtonElement).click();
    });
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 1,
      screen: 'scan',
      itemId: null,
    });

    await waitForPopState(() => window.history.back());
    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 0,
      screen: 'leaderboard',
      itemId: null,
    });
    expect(container.querySelector('#leaderboard-heading')).toBeTruthy();
  });

  it('opens History List when outside 150m or GPS fails, even if the house has <5 items', async () => {
    mockState.matchedByGps = false;
    mockState.allOutside = true;
    mockState.hasFewItems = true;
    await mountApp();

    expect(window.history.state).toMatchObject({
      hhNav: true,
      depth: 0,
      screen: 'leaderboard',
      itemId: null,
    });
    expect(container.querySelector('#leaderboard-heading')).toBeTruthy();
  });

  it('checks GPS even for a single house and treats GPS failure as List fallback', async () => {
    // Use the real implementation directly to verify single-house GPS behavior.
    const realModule = await vi.importActual<typeof import('../services/houseService')>(
      '../services/houseService'
    );
    expect(typeof resolveStartingHouse).toBe('function');

    const outside = await realModule.resolveStartingHouse([mockHouse], {
      getCoords: async () => ({ lat: 37.5, lng: -122.0 }),
      checkProximity: async () => ({ allowed: false, distanceMeters: 2500 }),
    });
    expect(outside).toEqual({
      house: mockHouse,
      matchedByGps: false,
      allOutside: true,
    });

    const inside = await realModule.resolveStartingHouse([mockHouse], {
      getCoords: async () => ({ lat: 37.77, lng: -122.41 }),
      checkProximity: async () => ({ allowed: true, distanceMeters: 15 }),
    });
    expect(inside).toEqual({
      house: mockHouse,
      matchedByGps: true,
      allOutside: false,
    });

    const gpsDenied = await realModule.resolveStartingHouse([mockHouse], {
      getCoords: async () => {
        throw new Error('permission denied');
      },
    });
    expect(gpsDenied).toEqual({
      house: mockHouse,
      matchedByGps: false,
      allOutside: true,
    });
  });
});
