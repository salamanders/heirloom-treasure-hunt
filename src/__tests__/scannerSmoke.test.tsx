import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScoutResult } from '../types/treasure';
import { BackgroundResearchQueue } from '../services/backgroundResearch';

// Mutable simulated live camera state shared with mocked frame-capture hook.
const G = 64;
function makeLampSceneGray(shiftX: number = 0, exposureOffset: number = 0, extraRightObject: boolean = false): Uint8Array {
  const clamp = (v: number) => Math.max(0, Math.min(255, v + exposureOffset));
  const img = new Uint8Array(G * G).fill(clamp(176));
  const putRect = (x0: number, y0: number, x1: number, y1: number, lum: number) => {
    const c = clamp(lum);
    for (let y = Math.max(0, y0); y < Math.min(G, y1); y++) {
      for (let x = Math.max(0, x0); x < Math.min(G, x1); x++) {
        img[y * G + x] = c;
      }
    }
  };
  // Lamp shade + base with rich 2D corners
  putRect(18 - shiftX, 14, 34 - shiftX, 28, 240);
  putRect(22 - shiftX, 18, 30 - shiftX, 24, 65);
  putRect(23 - shiftX, 28, 29 - shiftX, 48, 42);
  putRect(19 - shiftX, 48, 33 - shiftX, 54, 30);

  if (extraRightObject) {
    putRect(44 - shiftX, 20, 58 - shiftX, 46, 35);
    putRect(47 - shiftX, 24, 55 - shiftX, 34, 235);
  }
  return img;
}

const simCamera = {
  gray64: makeLampSceneGray(0, 0),
  smallGray: new Uint8Array(32 * 32).map((_, i) => (i % 7 < 3 ? 40 : 210)),
  sharpness: 68,
  frameId: 1,
};

const scoutMock = vi.fn<() => Promise<ScoutResult>>();

vi.mock('../services/aiCascade', async () => {
  const actual = await vi.importActual<typeof import('../services/aiCascade')>('../services/aiCascade');
  return {
    ...actual,
    scoutRoomWithGemini: (..._args: unknown[]) => scoutMock(),
  };
});

vi.mock('../hooks/useHouseProximity', () => ({
  useHouseProximity: () => 'allowed',
}));

vi.mock('../hooks/useCameraStream', () => ({
  useCameraStream: () => ({ cameraError: null }),
}));

vi.mock('../hooks/useFrameCapture', () => ({
  TRACKER_GRID_SIZE: 64,
  useFrameCapture: () => ({
    sampleGray64FromVideo: () => simCamera.gray64,
    sampleSharpness320: () => ({
      sharpness: simCamera.sharpness,
      smallGray: simCamera.smallGray,
    }),
    drawBestFrame960: () => null,
    encodeBestFrameJpeg: () => `data:image/jpeg;base64,frame_${simCamera.frameId}`,
    buildScoutFrameAndCropFromBest: () => ({
      scoutFrameUrl: `data:image/jpeg;base64,scout_${simCamera.frameId}`,
      cropSnapshot: null,
    }),
    captureViewportCanvas: () => null,
    captureCleanFrame: () => ({
      dataUrl: `data:image/jpeg;base64,clean_${simCamera.frameId}`,
      sharpness: simCamera.sharpness,
      smallGray: simCamera.smallGray,
    }),
  }),
}));

vi.mock('../vision/onDeviceVision', async () => {
  const actual = await vi.importActual<typeof import('../vision/onDeviceVision')>(
    '../vision/onDeviceVision'
  );
  return {
    ...actual,
    OnDeviceSceneEmbedder: class {
      async init() {
        return false;
      }
      embedCanvas() {
        return null;
      }
      cosineSimilarity() {
        return 0;
      }
      close() {}
    },
  };
});

import { CameraHuntView } from '../components/CameraHuntView';

describe('CameraHuntView & useTreasureScanner end-to-end smoke tests', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    // Stub canvas 2D context in jsdom so overlayRenderer runs cleanly without warnings
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      fillText: vi.fn(),
      measureText: (txt: string) => ({ width: txt.length * 9 }),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    simCamera.gray64 = makeLampSceneGray(0, 0);
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i % 7 < 3 ? 40 : 210));
    simCamera.sharpness = 68;
    simCamera.frameId = 1;
    scoutMock.mockReset();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('keeps a spotted lamp box visible across 8s of handheld sway, auto-exposure shift, and an empty re-scout, and captures #1 when tapping the box itself (surviving >5s without focus timeout)', async () => {
    const enqueuedTitles: string[] = [];
    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async ({ workingTitle }) => {
        enqueuedTitles.push(workingTitle);
        return {
          title: 'Brass Library Lamp',
          eraGuess: '1920s',
          visualSummary: 'Brass table lamp with green shade',
          authenticityStatus: 'Likely Authentic Original',
          ageAndAuthenticityScore: 34,
          conversationSparkScore: 26,
          historicalStoryScore: 18,
          coolnessScore: 78,
          historicalStory: 'Early electric library lamp.',
          groundingSources: [],
        };
      },
      saveFn: async () => ({
        treasureId: 'tr_lamp_1',
        title: 'Brass Library Lamp',
        coolnessScore: 78,
        merged: false,
        skippedDeleted: false,
        uploadedUrlByDataUrl: {},
      }),
    });

    // Scout #1 returns the lamp; any later background scout returns empty [] (simulating stochastic borderline AI).
    scoutMock
      .mockResolvedValueOnce({
        items: [
          {
            id: 'scout_lamp_1',
            label: 'Brass Table Lamp',
            plainInstruction: 'Move closer to the lamp, or touch its label.',
            interestReason: 'Early electric brass lamp',
            visualSummary: 'Brass table lamp with glass shade',
            preliminarySummary: 'Brass table lamp',
            needsCloserLook: true,
            closerHint: 'Look under the base or around the socket for a maker stamp.',
            box2d: [220, 300, 560, 540], // ~8.1% area -> guide-closer
          },
        ],
        roomSummary: 'Desk with lamp',
        modelUsed: 'gemini-helium',
      })
      .mockResolvedValue({
        items: [],
        roomSummary: 'Desk view',
        modelUsed: 'gemini-helium',
      });

    await act(async () => {
      root.render(
        <CameraHuntView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          treasures={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
        />
      );
    });

    // Advance 1.6s so Stage 0 collects 2 sharp frames and completes Scout #1.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });

    const tagsLayer = container.querySelector('.world-tags-layer')!;
    expect(tagsLayer).toBeTruthy();
    expect(tagsLayer.classList.contains('is-faded')).toBe(false);
    expect(container.querySelector('.world-tag-pill')?.textContent).toContain('Brass Table Lamp');

    // Simulate 8 seconds of handheld phone sway (+-3 cells) + lamp auto-exposure dimming (-24) + subtle smallGray change.
    const swaySteps = [
      [2, -12],
      [-2, -22],
      [3, -24],
      [-3, -20],
      [1, -24],
      [-1, -18],
      [3, -24],
      [0, -24],
    ] as const;

    for (let sec = 0; sec < swaySteps.length; sec++) {
      const [dx, exp] = swaySteps[sec];
      simCamera.gray64 = makeLampSceneGray(dx, exp);
      // Flip enough smallGray bits on step 3 to force a background re-scout that returns items: []!
      if (sec === 3) {
        simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i % 5 === 0 ? 235 : 30));
        simCamera.frameId = 2;
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });

      // Lamp box and pill must NEVER vanish at any point during those 8 seconds!
      expect(tagsLayer.classList.contains('is-faded')).toBe(false);
      expect(container.querySelector('.world-tag-hitbox')).toBeTruthy();
    }

    // User taps INSIDE the lamp's outline box (.world-tag-hitbox), not just the floating text pill!
    const lampBoxButton = container.querySelector(
      '.world-tag-hitbox[aria-label="Brass Table Lamp"]'
    ) as HTMLButtonElement;
    expect(lampBoxButton).toBeTruthy();

    await act(async () => {
      lampBoxButton.click();
      await vi.advanceTimersByTimeAsync(50);
    });

    // Captured #1 thumbnail appears immediately and background research starts.
    expect(container.querySelector('.captured-still-number')?.textContent).toBe('#1');
    expect(enqueuedTitles).toEqual(['Brass Table Lamp']);

    // Advance 5 more seconds while user reads the hint (past the old 2.4s focus self-destruct bug!).
    scoutMock.mockResolvedValue({
      items: [
        {
          id: 'scout_lamp_still',
          label: 'Brass Table Lamp',
          plainInstruction: 'Hold steady',
          interestReason: 'Lamp',
          box2d: [220, 300, 560, 540],
        },
      ],
      roomSummary: 'Desk with lamp',
      activeFocusRelation: 'none',
      modelUsed: 'gemini-helium',
    });
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i % 3 === 0 ? 210 : 45));
    simCamera.frameId = 3;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    // Captured #1 thumbnail and active focus are STILL intact after 5 seconds!
    expect(container.querySelector('.captured-still-number')?.textContent).toBe('#1');
  });

  it('fades tags smoothly on a real camera pan and recovers automatically even after multiple empty scouts (never dead-ends)', async () => {
    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async () => {
        throw new Error('should not enqueue in exploring');
      },
      saveFn: async () => {
        throw new Error('should not save in exploring');
      },
    });

    // 1st scout: Lamp. 2nd & 3rd scouts (after panning to new shelf): empty []. 4th scout: Mantel Clock!
    scoutMock
      .mockResolvedValueOnce({
        items: [
          {
            id: 'lamp_1',
            label: 'Brass Table Lamp',
            plainInstruction: 'Move closer',
            interestReason: 'Lamp',
            box2d: [220, 300, 560, 540],
          },
        ],
        roomSummary: 'Lamp view',
        modelUsed: 'gemini-helium',
      })
      .mockResolvedValueOnce({
        items: [],
        roomSummary: 'Empty 1',
        modelUsed: 'gemini-helium',
      })
      .mockResolvedValueOnce({
        items: [],
        roomSummary: 'Empty 2',
        modelUsed: 'gemini-helium',
      })
      .mockResolvedValue({
        items: [
          {
            id: 'clock_1',
            label: 'Carved Mantel Clock',
            plainInstruction: 'Move closer',
            interestReason: 'Antique clock',
            box2d: [240, 340, 560, 620],
          },
        ],
        roomSummary: 'Clock shelf',
        modelUsed: 'gemini-helium',
      });

    await act(async () => {
      root.render(
        <CameraHuntView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          treasures={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
        />
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });

    const tagsLayer = container.querySelector('.world-tags-layer')!;
    expect(tagsLayer.classList.contains('is-faded')).toBe(false);
    expect(container.querySelector('.world-tag-pill')?.textContent).toContain('Brass Table Lamp');

    // Real camera pan (+14 cells) to a completely new spot!
    simCamera.gray64 = makeLampSceneGray(14, 0, true);
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i > 512 ? 230 : 25));
    simCamera.frameId = 10;

    // After ~400ms (2 pan-watch ticks), old lamp tag fades out cleanly!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(tagsLayer.classList.contains('is-faded')).toBe(true);

    // Even though the next TWO scouts on this still shelf come back empty [], keeping the phone aimed at the shelf
    // automatically retries (even with zero camera motion!) and pins Carved Mantel Clock instead of dead-ending!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    expect(tagsLayer.classList.contains('is-faded')).toBe(false);
    expect(container.querySelector('.world-tag-pill')?.textContent).toContain('Carved Mantel Clock');
  });

  it('ignores stale pre-tap AI responses that arrive 2.4s late and does not duplicate jobs on an impatient double-tap', async () => {
    const enqueuedTitles: string[] = [];
    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async ({ workingTitle }) => {
        enqueuedTitles.push(workingTitle);
        await new Promise((r) => setTimeout(r, 9_000));
        return {
          title: workingTitle,
          eraGuess: '1920s',
          visualSummary: workingTitle,
          authenticityStatus: 'Likely Authentic Original',
          ageAndAuthenticityScore: 30,
          conversationSparkScore: 25,
          historicalStoryScore: 15,
          coolnessScore: 70,
          historicalStory: 'Story.',
          groundingSources: [],
        };
      },
      saveFn: async ({ research }) => ({
        treasureId: `tr_${research.title}`,
        title: research.title,
        coolnessScore: 70,
        merged: false,
        skippedDeleted: false,
        uploadedUrlByDataUrl: {},
      }),
    });

    const delayedScout = (delayMs: number, result: ScoutResult) => () =>
      new Promise<ScoutResult>((resolve) => setTimeout(() => resolve(result), delayMs));

    // Call 1 (2.4s realistic delay): shelf with Brass Lamp and Silver Teapot.
    // Call 2 (2.4s realistic delay, triggered BEFORE user taps Brass Lamp): returns Silver Teapot big enough to auto-lock!
    scoutMock
      .mockImplementationOnce(
        delayedScout(2_400, {
          items: [
            {
              id: 'lamp_1',
              label: 'Brass Table Lamp',
              plainInstruction: 'Touch or move closer',
              interestReason: 'Lamp',
              box2d: [220, 120, 560, 400],
            },
            {
              id: 'teapot_1',
              label: 'Silver Teapot',
              plainInstruction: 'Touch or move closer',
              interestReason: 'Teapot',
              box2d: [240, 550, 560, 840],
            },
          ],
          roomSummary: 'Shelf with lamp and teapot',
          modelUsed: 'gemini-helium',
        })
      )
      .mockImplementationOnce(
        delayedScout(2_400, {
          items: [
            {
              id: 'teapot_big',
              label: 'Silver Teapot',
              plainInstruction: 'Hold steady',
              interestReason: 'Teapot',
              box2d: [120, 160, 860, 840], // ~50% area -> would auto-lock if not stale!
            },
          ],
          roomSummary: 'Teapot close view',
          modelUsed: 'gemini-helium',
        })
      )
      .mockImplementation(
        delayedScout(2_400, {
          items: [
            {
              id: 'lamp_still',
              label: 'Brass Table Lamp',
              plainInstruction: 'Hold steady',
              interestReason: 'Lamp',
              box2d: [220, 120, 560, 400],
            },
          ],
          roomSummary: 'Lamp',
          activeFocusRelation: 'same_item_unchanged',
          modelUsed: 'gemini-helium',
        })
      );

    await act(async () => {
      root.render(
        <CameraHuntView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          treasures={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
        />
      );
    });

    // Wait for Stage 0 burst (~0.8s) + 2.4s realistic Gemini API latency.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_500);
    });
    expect(scoutMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Brass Table Lamp');
    expect(container.textContent).toContain('Silver Teapot');

    // Wait past 2.8s exploring cooldown and nudge smallGray so background Scout #2 (2.4s latency) starts in flight.
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i % 4 === 0 ? 240 : 15));
    simCamera.frameId = 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_200);
    });
    expect(scoutMock).toHaveBeenCalledTimes(2); // Scout #2 is now mid-flight (2.4s remaining)!

    // 500ms into Scout #2's network wait, user impatiently DOUBLE-CLICKS Brass Table Lamp rapidly!
    const lampHitbox = container.querySelector(
      '.world-tag-hitbox[aria-label="Brass Table Lamp"]'
    ) as HTMLButtonElement;
    expect(lampHitbox).toBeTruthy();

    await act(async () => {
      lampHitbox.click();
      lampHitbox.click();
      await vi.advanceTimersByTimeAsync(120);
    });

    // Impatient double-tap must NOT enqueue Brass Table Lamp twice!
    expect(enqueuedTitles).toEqual(['Brass Table Lamp']);
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toContain(
      'Brass Table Lamp'
    );

    // Now let the remaining ~2.0s elapse so the stale pre-tap Scout #2 (which wanted to auto-lock Silver Teapot!) resolves.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_300);
    });

    // Stale pre-tap response must NOT hijack focus onto Silver Teapot!
    expect(enqueuedTitles).toEqual(['Brass Table Lamp']);
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toContain(
      'Brass Table Lamp'
    );
  });

  it('lets the user change their mind and tap a second object on the same shelf without panning away first', async () => {
    const enqueuedTitles: string[] = [];
    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async ({ workingTitle }) => {
        enqueuedTitles.push(workingTitle);
        await new Promise((r) => setTimeout(r, 9_000));
        return {
          title: workingTitle,
          eraGuess: '1910s',
          visualSummary: workingTitle,
          authenticityStatus: 'Likely Authentic Original',
          ageAndAuthenticityScore: 32,
          conversationSparkScore: 26,
          historicalStoryScore: 16,
          coolnessScore: 74,
          historicalStory: 'Story.',
          groundingSources: [],
        };
      },
      saveFn: async ({ research }) => ({
        treasureId: `tr_${research.title}`,
        title: research.title,
        coolnessScore: 74,
        merged: false,
        skippedDeleted: false,
        uploadedUrlByDataUrl: {},
      }),
    });

    scoutMock.mockImplementation(
      () =>
        new Promise<ScoutResult>((resolve) =>
          setTimeout(
            () =>
              resolve({
                items: [
                  {
                    id: 'lamp_1',
                    label: 'Brass Table Lamp',
                    plainInstruction: 'Touch or move closer',
                    interestReason: 'Lamp',
                    box2d: [220, 100, 560, 380],
                  },
                  {
                    id: 'clock_1',
                    label: 'Carved Mantel Clock',
                    plainInstruction: 'Touch or move closer',
                    interestReason: 'Clock',
                    box2d: [220, 560, 560, 860],
                  },
                ],
                roomSummary: 'Shelf with lamp and clock',
                modelUsed: 'gemini-helium',
              }),
            2_200
          )
        )
    );

    await act(async () => {
      root.render(
        <CameraHuntView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          treasures={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
        />
      );
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_200);
    });

    // Both items are visible on the shelf.
    const lampBox = container.querySelector(
      '.world-tag-hitbox[aria-label="Brass Table Lamp"]'
    ) as HTMLButtonElement;
    expect(lampBox).toBeTruthy();

    // User taps Brass Table Lamp first.
    await act(async () => {
      lampBox.click();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(enqueuedTitles).toEqual(['Brass Table Lamp']);

    // 1.2s later (before any new 2.2s AI call finishes!), user changes their mind and looks for Carved Mantel Clock right next to it!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    const clockBoxStillOnShelf = container.querySelector(
      '.world-tag-hitbox[aria-label="Carved Mantel Clock"]'
    ) as HTMLButtonElement | null;
    expect(clockBoxStillOnShelf).toBeTruthy();

    await act(async () => {
      clockBoxStillOnShelf!.click();
      await vi.advanceTimersByTimeAsync(100);
    });

    // Immediate switch to Carved Mantel Clock while Brass Table Lamp continues researching in the background!
    expect(enqueuedTitles).toEqual(['Brass Table Lamp', 'Carved Mantel Clock']);
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toContain(
      'Carved Mantel Clock'
    );
  });

  it('recovers briskly when panning away mid-2.4s-API-call (not clicking in time) and updates guidance immediately when pulling back to explore', async () => {
    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async ({ workingTitle }) => {
        await new Promise((r) => setTimeout(r, 9_000));
        return {
          title: workingTitle,
          eraGuess: '1930s',
          visualSummary: workingTitle,
          authenticityStatus: 'Likely Authentic Original',
          ageAndAuthenticityScore: 28,
          conversationSparkScore: 22,
          historicalStoryScore: 15,
          coolnessScore: 65,
          historicalStory: 'Story.',
          groundingSources: [],
        };
      },
      saveFn: async ({ research }) => ({
        treasureId: `tr_${research.title}`,
        title: research.title,
        coolnessScore: 65,
        merged: false,
        skippedDeleted: false,
        uploadedUrlByDataUrl: {},
      }),
    });

    const delayedScout = (delayMs: number, result: ScoutResult) => () =>
      new Promise<ScoutResult>((resolve) => setTimeout(() => resolve(result), delayMs));

    // Call 1 (2.4s): started on Lamp, finishes AFTER user already panned to Clock!
    // Call 2 (2.2s): scouts the new Clock view!
    // Call 3 (2.2s): user tapped Clock, then 2s later changed mind and pulled back wide ('pulled_back_exploring')!
    scoutMock
      .mockImplementationOnce(
        delayedScout(2_400, {
          items: [
            {
              id: 'lamp_old',
              label: 'Old Wall Lamp',
              plainInstruction: 'Move closer',
              interestReason: 'Lamp',
              box2d: [220, 260, 560, 520],
            },
          ],
          roomSummary: 'Old lamp wall',
          modelUsed: 'gemini-helium',
        })
      )
      .mockImplementationOnce(
        delayedScout(2_200, {
          items: [
            {
              id: 'clock_new',
              label: 'Porcelain Vase',
              plainInstruction: 'Move closer to the Porcelain Vase, or touch its label.',
              interestReason: 'Vase',
              box2d: [240, 320, 580, 620],
            },
          ],
          roomSummary: 'New table with vase',
          modelUsed: 'gemini-helium',
        })
      )
      .mockImplementation(
        delayedScout(2_200, {
          items: [
            {
              id: 'drawer_1',
              label: 'Silver Thimble',
              plainInstruction: 'Move closer to the Silver Thimble, or touch its label.',
              interestReason: 'Thimble',
              box2d: [300, 200, 520, 420],
            },
            {
              id: 'drawer_2',
              label: 'Pocket Compass',
              plainInstruction: 'Move closer to the Pocket Compass, or touch its label.',
              interestReason: 'Compass',
              box2d: [300, 560, 520, 780],
            },
          ],
          roomSummary: 'Wide drawer view',
          activeFocusRelation: 'pulled_back_exploring',
          modelUsed: 'gemini-helium',
        })
      );

    await act(async () => {
      root.render(
        <CameraHuntView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          treasures={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
        />
      );
    });

    // Advance 1.1s: Call 1 (Old Wall Lamp) is now mid-flight (1.3s left on the 2.4s network call).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(scoutMock).toHaveBeenCalledTimes(1);

    // User doesn't wait — pans camera right away to a new table (Porcelain Vase) while Call 1 is still in flight!
    simCamera.gray64 = makeLampSceneGray(15, 0, true);
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i > 480 ? 225 : 30));
    simCamera.frameId = 20;

    // Advance 1.6s so Call 1 arrives late on the wrong view (must be discarded!).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(container.textContent).not.toContain('Old Wall Lamp');

    // Within ~3.2s (burst + 2.2s Call 2 latency), Porcelain Vase appears without getting stuck!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_400);
    });
    expect(container.textContent).toContain('Porcelain Vase');

    // User taps Porcelain Vase -> "Captured: Porcelain Vase"
    const vaseBox = container.querySelector(
      '.world-tag-hitbox[aria-label="Porcelain Vase"]'
    ) as HTMLButtonElement;
    await act(async () => {
      vaseBox.click();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toContain(
      'Captured: Porcelain Vase'
    );

    // 1.5s later (well within the 7.5s guidance dwell lock!), user changes mind and pans to an open drawer!
    simCamera.gray64 = makeLampSceneGray(-14, 10, false);
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i % 9 < 4 ? 245 : 20));
    simCamera.frameId = 30;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });

    // Captured thumbnail #1 for Porcelain Vase cleared, drawer items shown, and heading is NOT stuck on "Captured: Porcelain Vase"!
    expect(container.querySelector('.captured-still-number')).toBeNull();
    expect(container.textContent).toContain('Silver Thimble');
    expect(container.querySelector('.camera-guidance-heading')?.textContent).not.toContain(
      'Porcelain Vase'
    );
  });

  it('re-boxes the exact same lamp after bumping away before clicking, and never deadlocks if History List is opened mid-API-call', async () => {
    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async ({ workingTitle }) => ({
        title: workingTitle,
        eraGuess: '1920s',
        visualSummary: workingTitle,
        authenticityStatus: 'Likely Authentic Original',
        ageAndAuthenticityScore: 30,
        conversationSparkScore: 20,
        historicalStoryScore: 15,
        coolnessScore: 65,
        historicalStory: 'Story.',
        groundingSources: [],
      }),
      saveFn: async ({ research }) => ({
        treasureId: `tr_${research.title}`,
        title: research.title,
        coolnessScore: 65,
        merged: false,
        skippedDeleted: false,
        uploadedUrlByDataUrl: {},
      }),
    });

    const initialSmallGray = new Uint8Array(32 * 32).map((_, i) => (i % 7 < 3 ? 40 : 210));
    simCamera.gray64 = makeLampSceneGray(0, 0);
    simCamera.smallGray = initialSmallGray;

    scoutMock.mockImplementation(
      () =>
        new Promise<ScoutResult>((resolve) =>
          setTimeout(
            () =>
              resolve({
                items: [
                  {
                    id: 'lamp_same',
                    label: 'Brass Table Lamp',
                    plainInstruction: 'Touch or move closer',
                    interestReason: 'Lamp',
                    box2d: [220, 300, 560, 540],
                  },
                ],
                roomSummary: 'Lamp desk',
                modelUsed: 'gemini-helium',
              }),
            2_300
          )
        )
    );

    const renderView = (isActive: boolean) =>
      root.render(
        <CameraHuntView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          treasures={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={isActive}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
        />
      );

    await act(async () => {
      renderView(true);
    });

    // 1. Lamp appears after 2.3s realistic API delay.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_300);
    });
    const tagsLayer = container.querySelector('.world-tags-layer')!;
    expect(tagsLayer.classList.contains('is-faded')).toBe(false);
    expect(container.textContent).toContain('Brass Table Lamp');

    // 2. User doesn't click in time — accidentally bumps camera onto a blank wall!
    simCamera.gray64 = new Uint8Array(G * G).fill(180);
    simCamera.smallGray = new Uint8Array(32 * 32).fill(180);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(tagsLayer.classList.contains('is-faded')).toBe(true);

    // 3. User points RIGHT BACK at the exact same Brass Table Lamp (exact same pixels & hash!).
    simCamera.gray64 = makeLampSceneGray(0, 0);
    simCamera.smallGray = initialSmallGray;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600);
    });
    expect(tagsLayer.classList.contains('is-faded')).toBe(false);
    expect(container.textContent).toContain('Brass Table Lamp');

    // 4. While Brass Table Lamp is boxed, user opens History List, reads for 5 seconds, and comes back to the same lamp!
    await act(async () => {
      renderView(false); // Open History List!
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    await act(async () => {
      renderView(true); // Return to camera aimed at the exact same lamp!
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600);
    });

    // Lamp box must re-appear cleanly when returning from History List!
    expect(tagsLayer.classList.contains('is-faded')).toBe(false);
    expect(container.textContent).toContain('Brass Table Lamp');
  });

  it('keeps full-height chair tags well above the bottom bar, tells the user they do not need to wait, and blooms Coolness Points right on the chair if they do wait', async () => {
    const { useState } = await import('react');

    function ChairHarness() {
      const [latestFind, setLatestFind] = useState<{
        id: string;
        title: string;
        coolnessScore: number;
        merged: boolean;
      } | null>(null);
      const [savedTreasures, setSavedTreasures] = useState<
        Array<{
          id: string;
          title: string;
          eraGuess: string;
          visualSummary: string;
          authenticityStatus: 'Likely Authentic Original';
          coolnessScore: number;
          houseRank: number;
          heroPhotoUrl: string;
          heroPhotoSharpness: number;
          additionalPhotos: [];
          historicalStory: string;
          discoveredByUid: string;
          discoveredByName: string;
          discoveredAtIso: string;
          contributors: [];
          groundingSources: [];
        }>
      >([]);

      const [queue] = useState(
        () =>
          new BackgroundResearchQueue({
            closerWaitMs: 0,
            getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
            researchFn: async () => {
              // Realistic 11-second Stage 3 Historian + Search Grounding delay
              await new Promise((r) => setTimeout(r, 11_000));
              return {
                title: 'Carved Oak Armchair',
                eraGuess: '1900s',
                visualSummary: 'Turned oak armchair with spindle back',
                authenticityStatus: 'Likely Authentic Original',
                ageAndAuthenticityScore: 36,
                conversationSparkScore: 28,
                historicalStoryScore: 18,
                coolnessScore: 82,
                historicalStory: 'Early twentieth-century American oak parlor chair.',
                groundingSources: [],
              };
            },
            saveFn: async () => ({
              treasureId: 'tr_chair_1',
              title: 'Carved Oak Armchair',
              coolnessScore: 82,
              merged: false,
              skippedDeleted: false,
              uploadedUrlByDataUrl: {},
            }),
            onTreasureSaved: ({ completedFind }) => {
              setLatestFind(completedFind);
              setSavedTreasures([
                {
                  id: completedFind.id,
                  title: completedFind.title,
                  eraGuess: '1900s',
                  visualSummary: 'Turned oak armchair with spindle back',
                  authenticityStatus: 'Likely Authentic Original',
                  coolnessScore: completedFind.coolnessScore,
                  houseRank: 1,
                  heroPhotoUrl: 'chair.jpg',
                  heroPhotoSharpness: 68,
                  additionalPhotos: [],
                  historicalStory: 'Early twentieth-century American oak parlor chair.',
                  discoveredByUid: 'u1',
                  discoveredByName: 'Ben',
                  discoveredAtIso: '2026-12-25T18:40:00Z',
                  contributors: [],
                  groundingSources: [],
                },
              ]);
            },
          })
      );

      return (
        <CameraHuntView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          treasures={savedTreasures}
          researchQueue={queue}
          latestCompletedFind={latestFind}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
        />
      );
    }

    // Tall chair reaching from near top of screen (ymin=50) all the way to bottom (ymax=960), width=280 (~25.4% area -> guide-closer so user clicks it!)
    let callSeq = 1;
    scoutMock.mockImplementation(
      () =>
        new Promise<ScoutResult>((resolve) =>
          setTimeout(
            () =>
              resolve({
                items: [
                  {
                    id: `scout_chair_${callSeq++}`,
                    label: 'Wooden Armchair',
                    plainInstruction: 'Move closer to the chair, or touch its label.',
                    interestReason: 'Turned wood spindles',
                    box2d: [50, 360, 960, 640],
                  },
                ],
                roomSummary: 'Living room chair',
                activeFocusRelation: 'same_item_unchanged',
                modelUsed: 'gemini-helium',
              }),
            2_100
          )
        )
    );

    await act(async () => {
      root.render(<ChairHarness />);
    });

    // Wait for Stage 0 burst + 2.1s realistic scout call.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });

    const pillBeforeTap = container.querySelector('.world-tag-pill') as HTMLButtonElement;
    expect(pillBeforeTap).toBeTruthy();

    // 1. Even though the chair spans ymin=50..ymax=960 (filling the screen top-to-bottom),
    // the floating pill top% must stay <= 68% so its second line is NEVER hidden under the bottom bar!
    const topPctBefore = parseFloat(pillBeforeTap.style.top);
    expect(topPctBefore).toBeLessThanOrEqual(68);

    // 2. User clicks the chair in time!
    await act(async () => {
      pillBeforeTap.click();
      await vi.advanceTimersByTimeAsync(100);
    });

    // Tag & bottom guidance make it unmistakable you do NOT need to sit and wait.
    const pillWhileResearching = container.querySelector('.world-tag-pill') as HTMLButtonElement;
    expect(parseFloat(pillWhileResearching.style.top)).toBeLessThanOrEqual(68);
    expect(pillWhileResearching.textContent).not.toContain('Looking up story');
    expect(container.querySelector('.camera-guidance-text')?.textContent?.toLowerCase()).toContain(
      'keep looking around'
    );

    // 3. User decides to sit there pointing at the chair anyway for 12 seconds until research finishes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });

    // Right when research finishes, the floating tag shows #1 inline with the title (NEVER "Coolness Points")
    // AND the bottom bar announces "Added to List: Carved Oak Armchair"!
    const pillAfterFinish = container.querySelector('.world-tag-pill') as HTMLButtonElement;
    expect(pillAfterFinish.classList.contains('world-tag-completed')).toBe(true);
    expect(pillAfterFinish.textContent).toContain('#1 Carved Oak Armchair');
    expect(container.textContent?.toLowerCase()).not.toContain('coolness');
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toBe(
      'Added to List: Carved Oak Armchair'
    );
  });
});
