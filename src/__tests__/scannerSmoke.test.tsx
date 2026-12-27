import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompletedFindSummary, ScoutResult, HistoryItem } from '../types/history';
import { BackgroundResearchQueue } from '../services/backgroundResearch';
import { rankHouseItems } from '../services/historyMerge';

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

const scoutMock = vi.fn<(...args: unknown[]) => Promise<ScoutResult>>();

vi.mock('../services/aiCascade', async () => {
  const actual = await vi.importActual<typeof import('../services/aiCascade')>('../services/aiCascade');
  return {
    ...actual,
    scoutRoomWithGemini: (...args: unknown[]) => scoutMock(...args),
  };
});

const simProximity = { useReal: false };
const getCoordsMock = vi.fn();
const checkProximityMock = vi.fn();

vi.mock('../services/houseService', async () => {
  const actual = await vi.importActual<typeof import('../services/houseService')>('../services/houseService');
  return {
    ...actual,
    requestBrowserCoordinates: (...args: Parameters<typeof actual.requestBrowserCoordinates>) =>
      simProximity.useReal ? getCoordsMock(...args) : actual.requestBrowserCoordinates(...args),
    checkScanProximity: (...args: Parameters<typeof actual.checkScanProximity>) =>
      simProximity.useReal ? checkProximityMock(...args) : actual.checkScanProximity(...args),
  };
});

vi.mock('../hooks/useHouseProximity', async () => {
  const actual = await vi.importActual<typeof import('../hooks/useHouseProximity')>('../hooks/useHouseProximity');
  return {
    ...actual,
    useHouseProximity: (opts: Parameters<typeof actual.useHouseProximity>[0]) =>
      simProximity.useReal ? actual.useHouseProximity(opts) : 'allowed',
  };
});

const simCameraStream = { useReal: false };
vi.mock('../hooks/useCameraStream', async () => {
  const actual = await vi.importActual<typeof import('../hooks/useCameraStream')>('../hooks/useCameraStream');
  return {
    ...actual,
    useCameraStream: (opts: Parameters<typeof actual.useCameraStream>[0]) =>
      simCameraStream.useReal ? actual.useCameraStream(opts) : { cameraError: null },
  };
});

vi.mock('../hooks/useFrameCapture', () => ({
  TRACKER_GRID_SIZE: 64,
  useFrameCapture: () => ({
    sampleGray64FromVideo: () => simCamera.gray64,
    sampleSharpness960: () => ({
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

import { CameraScanView } from '../components/CameraScanView';

describe('CameraScanView & useHistoryScanner end-to-end smoke tests', () => {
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
    simProximity.useReal = false;
    simCameraStream.useReal = false;
    getCoordsMock.mockReset();
    checkProximityMock.mockReset();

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
          historyScore: 78,
          historicalStory: 'Early electric library lamp.',
          groundingSources: [],
        };
      },
      saveFn: async () => ({
        itemId: 'tr_lamp_1',
        title: 'Brass Library Lamp',
        historyScore: 78,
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
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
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
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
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
          historyScore: 70,
          historicalStory: 'Story.',
          groundingSources: [],
        };
      },
      saveFn: async ({ research }) => ({
        itemId: `tr_${research.title}`,
        title: research.title,
        historyScore: 70,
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
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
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
          historyScore: 74,
          historicalStory: 'Story.',
          groundingSources: [],
        };
      },
      saveFn: async ({ research }) => ({
        itemId: `tr_${research.title}`,
        title: research.title,
        historyScore: 74,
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
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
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
          historyScore: 65,
          historicalStory: 'Story.',
          groundingSources: [],
        };
      },
      saveFn: async ({ research }) => ({
        itemId: `tr_${research.title}`,
        title: research.title,
        historyScore: 65,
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
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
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
        historyScore: 65,
        historicalStory: 'Story.',
        groundingSources: [],
      }),
      saveFn: async ({ research }) => ({
        itemId: `tr_${research.title}`,
        title: research.title,
        historyScore: 65,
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
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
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

  it('keeps full-height chair tags well above the bottom bar, tells the user they do not need to wait, and blooms the rank tag right on the chair if they do wait', async () => {
    const { useState } = await import('react');

    function ChairHarness() {
      const [latestFind, setLatestFind] = useState<{
        id: string;
        title: string;
        historyScore: number;
        merged: boolean;
      } | null>(null);
      const [savedItems, setSavedItems] = useState<
        Array<{
          id: string;
          title: string;
          eraGuess: string;
          visualSummary: string;
          authenticityStatus: 'Likely Authentic Original';
          historyScore: number;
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
                historyScore: 82,
                historicalStory: 'Early twentieth-century American oak parlor chair.',
                groundingSources: [],
              };
            },
            saveFn: async () => ({
              itemId: 'tr_chair_1',
              title: 'Carved Oak Armchair',
              historyScore: 82,
              merged: false,
              skippedDeleted: false,
              uploadedUrlByDataUrl: {},
            }),
            onItemSaved: ({ completedFind }) => {
              setLatestFind(completedFind);
              setSavedItems([
                {
                  id: completedFind.id,
                  title: completedFind.title,
                  eraGuess: '1900s',
                  visualSummary: 'Turned oak armchair with spindle back',
                  authenticityStatus: 'Likely Authentic Original',
                  historyScore: completedFind.historyScore,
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
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={savedItems}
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

    // Right when research finishes, the floating tag shows #1 inline with the title (NEVER numeric ranking points)
    // AND the bottom bar announces "Added to List: Carved Oak Armchair"!
    const pillAfterFinish = container.querySelector('.world-tag-pill') as HTMLButtonElement;
    expect(pillAfterFinish.classList.contains('world-tag-completed')).toBe(true);
    expect(pillAfterFinish.textContent).toContain('#1 Carved Oak Armchair');
    expect(container.textContent?.toLowerCase()).not.toContain('coolness');
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toBe(
      'Added to List: Carved Oak Armchair'
    );
  });

  it('attaches underside #2 clue photo without camera-shake amnesia and passes 2-photo cluster with hero selection', async () => {
    const saveSpy = vi.fn(async () => ({
      itemId: 'tr_bowl_1',
      title: 'McCoy Blue Pottery Bowl',
      historyScore: 84,
      merged: false,
      skippedDeleted: false,
      uploadedUrlByDataUrl: {},
    }));

    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async () => {
        await new Promise((r) => setTimeout(r, 8_000));
        return {
          title: 'McCoy Blue Pottery Bowl',
          eraGuess: '1940s',
          visualSummary: 'Blue stoneware mixing bowl with McCoy USA base stamp',
          authenticityStatus: 'Likely Authentic Original',
          ageAndAuthenticityScore: 35,
          conversationSparkScore: 28,
          historicalStoryScore: 21,
          historyScore: 84,
          bestHeroPhotoIndex: 0,
          historicalStory: 'Mid-century Brush-McCoy stoneware bowl.',
          groundingSources: [],
        };
      },
      saveFn: saveSpy,
    });

    scoutMock
      .mockResolvedValueOnce({
        items: [
          {
            id: 'bowl_1',
            label: 'Blue Pottery Bowl',
            plainInstruction: 'Move closer or touch label',
            interestReason: 'Vintage stoneware bowl',
            visualSummary: 'Blue glazed ceramic bowl',
            needsCloserLook: true,
            closerHint: 'Flip the bowl over to check for a maker stamp.',
            box2d: [220, 280, 580, 620],
          },
        ],
        roomSummary: 'Table with blue bowl',
        modelUsed: 'gemini-helium',
      })
      .mockResolvedValue({
        items: [
          {
            id: 'bowl_stamp',
            label: 'Bowl Underside',
            plainInstruction: 'Hold steady',
            interestReason: 'Maker stamp',
            box2d: [260, 300, 620, 660],
          },
        ],
        roomSummary: 'Underside stamp view',
        activeFocusRelation: 'same_item_new_clue',
        focusFeedback: 'Found the McCoy USA stamp on the base.',
        modelUsed: 'gemini-helium',
      });

    await act(async () => {
      root.render(
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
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

    // Scout #1 completes
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });

    const bowlBox = container.querySelector(
      '.world-tag-hitbox[aria-label="Blue Pottery Bowl"]'
    ) as HTMLButtonElement;
    expect(bowlBox).toBeTruthy();

    // User taps Blue Pottery Bowl -> #1 thumbnail renders & Revision 1 (8s) starts
    await act(async () => {
      bowlBox.click();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(
      Array.from(container.querySelectorAll('.captured-still-number')).map((el) => el.textContent)
    ).toEqual(['#1']);

    // User lifts & flips bowl: camera pans/shakes -> 2D overlay fades out, #1 thumbnail stays
    simCamera.gray64 = makeLampSceneGray(15, -10, true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });

    const tagsLayer = container.querySelector('.world-tags-layer')!;
    expect(tagsLayer.classList.contains('is-faded')).toBe(true);
    expect(
      Array.from(container.querySelectorAll('.captured-still-number')).map((el) => el.textContent)
    ).toEqual(['#1']);

    // Camera settles on underside with distinct perceptual hash (distance >= 5)
    simCamera.frameId = 2;
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i > 512 ? 230 : 25));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    // Scout #2 received activeFocusContext with Blue Pottery Bowl & photoCount: 1
    expect(scoutMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(scoutMock.mock.calls[1][3]).toMatchObject({
      label: 'Blue Pottery Bowl',
      photoCount: 1,
    });

    expect(
      Array.from(container.querySelectorAll('.captured-still-number')).map((el) => el.textContent)
    ).toEqual(['#1', '#2']);
    expect(container.querySelector('.world-tag-sublabel')?.textContent).toBe(
      '2 pictures · Keep exploring'
    );
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toBe(
      'Picture 2 Added: Blue Pottery Bowl'
    );
    expect(container.querySelector('.camera-guidance-text')?.textContent).toContain(
      'Found the McCoy USA stamp on the base.'
    );

    // Advance past Revision 2's 8s delay (Revision 1 was superseded so saveFn runs only once)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });

    expect(saveSpy).toHaveBeenCalledTimes(1);
    const savedArgs = saveSpy.mock.calls[0] as unknown as Array<{
      photos: Array<{ isDetail?: boolean; preferredHero?: boolean }>;
    }>;
    expect(savedArgs[0].photos).toHaveLength(2);
    expect(savedArgs[0].photos[0]).toMatchObject({ isDetail: false, preferredHero: true });
    expect(savedArgs[0].photos[1]).toMatchObject({ isDetail: true });
  });

  it('pauses after 90s when resting, wakes on pickup, and handles real useCameraStream visibility sleep/wake and camera errors', async () => {
    simCameraStream.useReal = true;

    const origMediaDevicesDesc = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const origVisibilityDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const origPlayDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'play');

    const stopSpy = vi.fn();
    const getUserMediaMock = vi.fn(async () => ({
      getTracks: () => [{ stop: stopSpy }],
    }));

    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: getUserMediaMock },
      configurable: true,
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      value: vi.fn(async () => undefined),
      configurable: true,
    });

    try {
      const queue = new BackgroundResearchQueue({
        closerWaitMs: 0,
        getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
        researchFn: async () => {
          throw new Error('not expected');
        },
        saveFn: async () => {
          throw new Error('not expected');
        },
      });

      scoutMock.mockResolvedValue({
        items: [],
        roomSummary: 'Quiet table',
        modelUsed: 'gemini-helium',
      });

      await act(async () => {
        root.render(
          <CameraScanView
            user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
            house={{
              houseId: 'h1',
              nickname: 'Starter House',
              role: 'creator',
              joinedAtIso: '2026-12-25T00:00:00Z',
            }}
            items={[]}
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

      expect(getUserMediaMock).toHaveBeenCalledTimes(1);

      // Keep camera completely still for 92s -> resting pause triggers
      await act(async () => {
        await vi.advanceTimersByTimeAsync(92_000);
      });

      expect(container.querySelector('.camera-guidance-heading')?.textContent).toBe(
        'Paused While Phone Is Resting'
      );

      const callsWhileResting = scoutMock.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(scoutMock).toHaveBeenCalledTimes(callsWhileResting);

      // Pick up phone -> wakes up and scouts Carved Mantel Clock
      scoutMock.mockResolvedValue({
        items: [
          {
            id: 'clock_wake',
            label: 'Carved Mantel Clock',
            plainInstruction: 'Move closer',
            interestReason: 'Antique clock',
            box2d: [220, 300, 560, 580],
          },
        ],
        roomSummary: 'Mantel shelf',
        modelUsed: 'gemini-helium',
      });
      simCamera.gray64 = makeLampSceneGray(12, 0, true);
      simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i > 512 ? 230 : 25));
      simCamera.frameId = 5;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });

      expect(container.querySelector('.camera-guidance-heading')?.textContent).not.toBe(
        'Paused While Phone Is Resting'
      );
      expect(container.textContent).toContain('Carved Mantel Clock');

      // Tab goes hidden -> stops tracks; returns visible -> re-opens camera
      Object.defineProperty(document, 'visibilityState', {
        value: 'hidden',
        configurable: true,
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(stopSpy).toHaveBeenCalled();

      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
      });
      expect(getUserMediaMock).toHaveBeenCalledTimes(2);

      // Camera permission/hardware error on wake surfaces warning banner
      getUserMediaMock.mockRejectedValueOnce(new Error('NotAllowedError'));
      Object.defineProperty(document, 'visibilityState', {
        value: 'hidden',
        configurable: true,
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[role="alert"].status-warn')?.textContent).toContain(
        'We could not turn on your phone camera'
      );
    } finally {
      if (origVisibilityDesc) {
        Object.defineProperty(document, 'visibilityState', origVisibilityDesc);
      } else {
        Object.defineProperty(document, 'visibilityState', {
          value: 'visible',
          configurable: true,
        });
      }
      if (origMediaDevicesDesc) {
        Object.defineProperty(navigator, 'mediaDevices', origMediaDevicesDesc);
      }
      if (origPlayDesc) {
        Object.defineProperty(HTMLMediaElement.prototype, 'play', origPlayDesc);
      }
    }
  });

  it('blocks scanning outside 150m via real useHouseProximity and shows GPS permission-denied guidance', async () => {
    simProximity.useReal = true;

    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async () => {
        throw new Error('not expected');
      },
      saveFn: async () => {
        throw new Error('not expected');
      },
    });

    // Sub-case A: outside 150m house boundary
    const viewListSpy = vi.fn();
    getCoordsMock.mockResolvedValue({ lat: 37.78, lng: -122.41 });
    checkProximityMock.mockResolvedValue({
      allowed: false,
      distanceMeters: 340,
      maxRadiusMeters: 150,
    });

    await act(async () => {
      root.render(
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={viewListSpy}
          onOpenInvite={() => {}}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const shell = container.querySelector('.camera-fullscreen-shell') as HTMLElement;
    expect(shell.hidden).toBe(true);
    expect(container.querySelector('.scan-padded-sheet h1')?.textContent).toBe(
      'You Are Outside the 150-Meter House Boundary'
    );
    expect(container.textContent).toContain('340 meters');
    expect(scoutMock).not.toHaveBeenCalled();

    const outsideListBtn = container.querySelector('#btn-outside-view-list') as HTMLButtonElement;
    expect(outsideListBtn).toBeTruthy();
    await act(async () => {
      outsideListBtn.click();
    });
    expect(viewListSpy).toHaveBeenCalledTimes(1);

    // Sub-case B: GPS permission denied
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);

    getCoordsMock.mockRejectedValue(
      Object.assign(new Error('denied'), { code: 'geo/permission-denied' })
    );

    await act(async () => {
      root.render(
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={viewListSpy}
          onOpenInvite={() => {}}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[role="alert"].status-error')?.textContent).toContain(
      'We need your phone location'
    );
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toBe(
      'Location Access Needed'
    );
  });

  it('surfaces background research errors, clears them on next tap, and downgrades live tag when a saved item is deleted from items', async () => {
    const { useState } = await import('react');
    const {
      createActionableError,
      toActionableError,
    } = await import('../services/plainErrors');
    let deleteSavedItemFromFirestoreOnly: (id: string) => void = () => {};

    function ShelfHarness() {
      const [latestFind, setLatestFind] = useState<{
        id: string;
        title: string;
        historyScore: number;
        merged: boolean;
      } | null>(null);
      const [bgError, setBgError] = useState<ReturnType<typeof createActionableError> | null>(null);
      const [savedItems, setSavedItems] = useState<
        Array<{
          id: string;
          title: string;
          eraGuess: string;
          visualSummary: string;
          authenticityStatus: 'Likely Authentic Original';
          historyScore: number;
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

      deleteSavedItemFromFirestoreOnly = (id: string) => {
        setSavedItems((prev) => prev.filter((t) => t.id !== id));
      };

      const [queue] = useState(
        () =>
          new BackgroundResearchQueue({
            closerWaitMs: 0,
            getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
            researchFn: async ({ workingTitle }) => {
              await new Promise((r) => setTimeout(r, 400));
              if (workingTitle === 'Cracked Pocket Watch') {
                const { PlainEnglishError } = await import('../services/plainErrors');
                throw new PlainEnglishError(
                  "Your family has reached today's limit of 30 history lookups."
                );
              }
              return {
                title: 'Silver Spoon',
                eraGuess: '1890s',
                visualSummary: 'Sterling silver monogrammed spoon',
                authenticityStatus: 'Likely Authentic Original',
                ageAndAuthenticityScore: 34,
                conversationSparkScore: 26,
                historicalStoryScore: 20,
                historyScore: 80,
                historicalStory: 'Late Victorian sterling spoon.',
                groundingSources: [],
              };
            },
            saveFn: async () => ({
              itemId: 'tr_spoon',
              title: 'Silver Spoon',
              historyScore: 80,
              merged: false,
              skippedDeleted: false,
              uploadedUrlByDataUrl: {},
            }),
            onItemSaved: ({ completedFind }) => {
              setLatestFind(completedFind);
              setSavedItems([
                {
                  id: completedFind.id,
                  title: completedFind.title,
                  eraGuess: '1890s',
                  visualSummary: 'Sterling silver monogrammed spoon',
                  authenticityStatus: 'Likely Authentic Original',
                  historyScore: completedFind.historyScore,
                  houseRank: 1,
                  heroPhotoUrl: 'spoon.jpg',
                  heroPhotoSharpness: 68,
                  additionalPhotos: [],
                  historicalStory: 'Late Victorian sterling spoon.',
                  discoveredByUid: 'u1',
                  discoveredByName: 'Ben',
                  discoveredAtIso: '2026-12-25T18:40:00Z',
                  contributors: [],
                  groundingSources: [],
                },
              ]);
            },
            onJobError: ({ workingTitle, error }) => {
              const actionable = toActionableError(error, {
                whatHappened: `Could not finish researching ${workingTitle}.`,
                howToFix: 'Please try pointing at it again.',
              });
              setBgError(
                createActionableError(
                  `Could not finish researching ${workingTitle}: ${actionable.whatHappened}`,
                  actionable.howToFix,
                  actionable.code
                )
              );
            },
          })
      );

      return (
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={savedItems}
          researchQueue={queue}
          latestCompletedFind={latestFind}
          backgroundError={bgError}
          isActive={true}
          onClearBackgroundError={() => setBgError(null)}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
        />
      );
    }

    scoutMock.mockResolvedValue({
      items: [
        {
          id: 'watch_1',
          label: 'Cracked Pocket Watch',
          plainInstruction: 'Move closer or touch label',
          interestReason: 'Pocket watch',
          box2d: [220, 120, 560, 400],
        },
        {
          id: 'spoon_1',
          label: 'Silver Spoon',
          plainInstruction: 'Move closer or touch label',
          interestReason: 'Sterling spoon',
          box2d: [220, 560, 560, 840],
        },
      ],
      roomSummary: 'Shelf with watch and spoon',
      modelUsed: 'gemini-helium',
    });

    await act(async () => {
      root.render(<ShelfHarness />);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });

    const watchHitbox = container.querySelector(
      '.world-tag-hitbox[aria-label="Cracked Pocket Watch"]'
    ) as HTMLButtonElement;
    expect(watchHitbox).toBeTruthy();

    await act(async () => {
      watchHitbox.click();
      await vi.advanceTimersByTimeAsync(500);
    });

    const errorAlert = container.querySelector('[role="alert"].status-error');
    expect(errorAlert?.textContent).toContain('Cracked Pocket Watch');
    expect(errorAlert?.textContent).toContain('limit of 30');
    expect(container.querySelector('.camera-viewport')).toBeTruthy();
    expect((container.querySelector('.camera-fullscreen-shell') as HTMLElement).hidden).toBe(false);

    // Tap Silver Spoon -> clears background error immediately
    const spoonHitbox = container.querySelector(
      '.world-tag-hitbox[aria-label="Silver Spoon"]'
    ) as HTMLButtonElement;
    expect(spoonHitbox).toBeTruthy();

    await act(async () => {
      spoonHitbox.click();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(container.querySelector('[role="alert"].status-error')).toBeNull();

    // Spoon research finishes -> floating tag becomes world-tag-completed with '#1 Silver Spoon'
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    const findSpoonPill = () =>
      Array.from(container.querySelectorAll('.world-tag-pill')).find((el) =>
        el.textContent?.includes('Silver Spoon')
      ) as HTMLButtonElement | undefined;

    const completedSpoonPill = findSpoonPill();
    expect(completedSpoonPill).toBeTruthy();
    expect(completedSpoonPill!.classList.contains('world-tag-completed')).toBe(true);
    expect(completedSpoonPill!.textContent).toContain('#1 Silver Spoon');

    // Simulate deleting tr_spoon from Firestore while latestFind still holds { id: 'tr_spoon', ... }
    await act(async () => {
      deleteSavedItemFromFirestoreOnly('tr_spoon');
    });

    const downgradedSpoonPill = findSpoonPill();
    expect(downgradedSpoonPill).toBeTruthy();
    expect(downgradedSpoonPill!.classList.contains('world-tag-completed')).toBe(false);
    expect(downgradedSpoonPill!.classList.contains('world-tag-unexplored')).toBe(true);
    expect(downgradedSpoonPill!.querySelector('.world-tag-sublabel')?.textContent).toBe(
      'Move closer or touch'
    );
    expect(downgradedSpoonPill!.textContent).not.toContain('In History List');
  });

  it('walks hands-free through a living room: auto-locks without tapping, avoids duplicate saves, drops focus when panning to a new table, and keeps saved #1/#2 from hijacking an unfound item', async () => {
    const { useState } = await import('react');
    const makePatternGray = (bits: (bucket: number) => boolean) => {
      const arr = new Uint8Array(32 * 32);
      for (let b = 0; b < 64; b++) {
        const val = bits(b) ? 235 : 25;
        for (let k = 0; k < 16; k++) {
          arr[b * 16 + k] = val;
        }
      }
      return arr;
    };

    const enqueuedTitles: string[] = [];

    function LivingRoomHarness() {
      const [savedItems, setSavedItems] = useState<HistoryItem[]>([]);
      const [latestFind, setLatestFind] = useState<CompletedFindSummary | null>(null);
      const [queue] = useState(
        () =>
          new BackgroundResearchQueue({
            closerWaitMs: 0,
            getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
            researchFn: async ({ workingTitle }) => {
              enqueuedTitles.push(workingTitle);
              const isCompass = workingTitle === 'Pocket Compass';
              await new Promise((r) => setTimeout(r, isCompass ? 7_000 : 12_000));
              const score = isCompass ? 88 : 72;
              return {
                title: workingTitle,
                eraGuess: isCompass ? '1910s' : '1920s',
                visualSummary: workingTitle,
                authenticityStatus: 'Likely Authentic Original',
                ageAndAuthenticityScore: isCompass ? 38 : 30,
                conversationSparkScore: isCompass ? 30 : 24,
                historicalStoryScore: isCompass ? 20 : 18,
                historyScore: score,
                historicalStory: `Story of ${workingTitle}.`,
                groundingSources: [],
              };
            },
            saveFn: async ({ research }) => ({
              itemId: `tr_${research.title}`,
              title: research.title,
              historyScore: research.historyScore,
              merged: false,
              skippedDeleted: false,
              uploadedUrlByDataUrl: {},
            }),
            onItemSaved: ({ completedFind }) => {
              setLatestFind(completedFind);
              setSavedItems((prev) =>
                rankHouseItems([
                  ...prev.filter((t) => t.id !== completedFind.id),
                  {
                    id: completedFind.id,
                    title: completedFind.title,
                    eraGuess: completedFind.title === 'Pocket Compass' ? '1910s' : '1920s',
                    visualSummary: completedFind.title,
                    authenticityStatus: 'Likely Authentic Original',
                    historyScore: completedFind.historyScore,
                    houseRank: 1,
                    heroPhotoUrl: `${completedFind.id}.jpg`,
                    heroPhotoSharpness: 68,
                    additionalPhotos: [],
                    historicalStory: `Story of ${completedFind.title}.`,
                    discoveredByUid: 'u1',
                    discoveredByName: 'Ben',
                    discoveredAtIso: '2026-12-26T19:00:00Z',
                    contributors: [],
                    groundingSources: [],
                  },
                ])
              );
            },
          })
      );

      return (
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={savedItems}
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

    const scoutByFrameId = (frameId: number): ScoutResult => {
      switch (frameId) {
        case 1:
          return {
            items: [
              {
                id: 'clock_wide',
                label: 'Carved Mantel Clock',
                plainInstruction: 'Move closer or touch',
                interestReason: 'Antique clock',
                box2d: [280, 140, 540, 380],
              },
              {
                id: 'candle_wide',
                label: 'Brass Candlesticks',
                plainInstruction: 'Move closer or touch',
                interestReason: 'Pair of brass candlesticks',
                box2d: [280, 600, 540, 840],
              },
            ],
            roomSummary: 'Mantel shelf',
            modelUsed: 'gemini-helium',
          };
        case 2:
          return {
            items: [
              {
                id: 'clock_close',
                label: 'Carved Mantel Clock',
                plainInstruction: 'Hold steady',
                interestReason: 'Antique clock',
                box2d: [160, 200, 840, 800], // 40.8% area -> auto-lock!
              },
              {
                id: 'candle_edge',
                label: 'Brass Candlesticks',
                plainInstruction: 'Move closer',
                interestReason: 'Candlesticks',
                box2d: [360, 20, 580, 140], // 2.6% area
              },
            ],
            roomSummary: 'Close-up of clock',
            modelUsed: 'gemini-helium',
          };
        case 3:
          return {
            items: [
              {
                id: 'clock_followup_raw',
                label: 'Carved Mantel Clock',
                plainInstruction: 'Hold steady',
                interestReason: 'Clock',
                box2d: [170, 210, 830, 790],
              },
            ],
            roomSummary: 'Clock still centered',
            activeFocusRelation: 'none',
            modelUsed: 'gemini-helium',
          };
        case 4:
          return {
            items: [
              {
                id: 'thimble_side',
                label: 'Silver Thimble',
                plainInstruction: 'Move closer or touch',
                interestReason: 'Vintage thimble',
                box2d: [300, 180, 540, 400],
              },
              {
                id: 'compass_side',
                label: 'Pocket Compass',
                plainInstruction: 'Move closer or touch',
                interestReason: 'Brass compass',
                box2d: [300, 580, 540, 820],
              },
            ],
            roomSummary: 'Side table',
            activeFocusRelation: 'none',
            modelUsed: 'gemini-helium',
          };
        case 5:
          return {
            items: [
              {
                id: 'compass_close',
                label: 'Pocket Compass',
                plainInstruction: 'Hold steady',
                interestReason: 'Brass compass',
                box2d: [150, 180, 850, 820],
              },
            ],
            roomSummary: 'Close-up of compass',
            activeFocusRelation: 'none',
            modelUsed: 'gemini-helium',
          };
        default:
          return {
            items: [
              {
                id: 'compass_saved',
                label: 'Pocket Compass',
                plainInstruction: 'Already saved',
                interestReason: 'Brass compass',
                matchedExistingItemId: 'tr_Pocket Compass',
                box2d: [120, 40, 880, 620], // 44% area, saved -> must NOT hijack auto-lock
              },
              {
                id: 'clock_saved',
                label: 'Carved Mantel Clock',
                plainInstruction: 'Already saved',
                interestReason: 'Antique clock',
                matchedExistingItemId: 'tr_Carved Mantel Clock',
                box2d: [240, 640, 520, 880],
              },
              {
                id: 'thimble_unfound',
                label: 'Silver Thimble',
                plainInstruction: 'Move closer or touch',
                interestReason: 'Vintage thimble',
                box2d: [600, 660, 820, 860],
              },
            ],
            roomSummary: 'Shelf with saved and unfound items',
            activeFocusRelation: 'pulled_back_exploring',
            modelUsed: 'gemini-helium',
          };
      }
    };

    scoutMock.mockImplementation(() => {
      const result = scoutByFrameId(simCamera.frameId);
      return new Promise<ScoutResult>((resolve) => setTimeout(() => resolve(result), 200));
    });

    simCamera.gray64 = makeLampSceneGray(0, 0);
    simCamera.smallGray = makePatternGray((b) => b % 2 === 0);
    simCamera.frameId = 1;

    await act(async () => {
      root.render(<LivingRoomHarness />);
    });

    // 1. Wide mantel view -> both tags beckon.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    expect(container.textContent).toContain('Carved Mantel Clock');
    expect(container.textContent).toContain('Brass Candlesticks');
    expect(container.querySelector('.camera-guidance-text')?.textContent).toContain(
      'Spotted 2 potential finds'
    );

    // 2. Hands-free lean-in (no tap!) past 2.8s exploring cooldown -> auto-lock captures #1 for Clock.
    simCamera.smallGray = makePatternGray((b) => b < 32);
    simCamera.frameId = 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_200);
    });
    expect(container.querySelector('.captured-still-number')?.textContent).toBe('#1');
    expect(enqueuedTitles).toEqual(['Carved Mantel Clock']);
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toContain(
      'Carved Mantel Clock'
    );

    // 3. Hold steady with slight tilt — realistic LLM returns Clock with activeFocusRelation: 'none' and no ID -> MUST NOT duplicate!
    simCamera.smallGray = makePatternGray((b) => b % 4 < 2);
    simCamera.frameId = 3;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    expect(enqueuedTitles).toEqual(['Carved Mantel Clock']);

    // 4. Change mind mid-look (inside 7.5s dwell window!) and pan to a side table with 2 different items.
    simCamera.gray64 = makeLampSceneGray(15, 0, true);
    simCamera.smallGray = makePatternGray((b) => Math.floor(b / 8) % 2 === 0);
    simCamera.frameId = 4;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(container.querySelector('.captured-still-number')).toBeNull();
    expect(container.querySelector('.camera-guidance-heading')?.textContent).not.toContain(
      'Carved Mantel Clock'
    );
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toBe(
      'Exploring Around You'
    );
    expect(container.textContent).toContain('Silver Thimble');
    expect(container.textContent).toContain('Pocket Compass');

    // 5. Lean in hands-free to Pocket Compass while Clock finishes saving in background.
    simCamera.smallGray = makePatternGray((b) => (b + Math.floor(b / 8)) % 2 === 0);
    simCamera.frameId = 5;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_200);
    });
    expect(container.querySelector('.captured-still-number')?.textContent).toBe('#1');
    expect(enqueuedTitles).toEqual(['Carved Mantel Clock', 'Pocket Compass']);

    // Advance so Clock finishes saving while Compass is still running -> active Compass heading must NOT be hijacked!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_200);
    });
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toContain(
      'Pocket Compass'
    );

    // Finish saving Pocket Compass (score 88 > Clock 72).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });

    // 6. Pan wide to mixed shelf: #1 Compass (huge!), #2 Clock, and unfound Silver Thimble.
    simCamera.gray64 = makeLampSceneGray(-14, 0, false);
    simCamera.smallGray = makePatternGray((b) => b % 3 === 0);
    simCamera.frameId = 6;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });

    const pills = Array.from(container.querySelectorAll('.world-tag-pill'));
    const compassPill = pills.find((el) => el.textContent?.includes('Pocket Compass'));
    const clockPill = pills.find((el) => el.textContent?.includes('Carved Mantel Clock'));
    const thimblePill = pills.find((el) => el.textContent?.includes('Silver Thimble'));

    expect(compassPill?.classList.contains('world-tag-completed')).toBe(true);
    expect(compassPill?.textContent).toContain('#1 Pocket Compass');
    expect(clockPill?.classList.contains('world-tag-completed')).toBe(true);
    expect(clockPill?.textContent).toContain('#2 Carved Mantel Clock');
    expect(thimblePill?.classList.contains('world-tag-unexplored')).toBe(true);
    expect(enqueuedTitles).toEqual(['Carved Mantel Clock', 'Pocket Compass']);
    expect(container.querySelector('.captured-still-number')).toBeNull();
  });

  it('rummages a 4-item junk drawer: flushes abandoned close-up wait when tapping a neighbor and upgrades saved photo without re-running historian AI', async () => {
    const { useState } = await import('react');
    const makePatternGray = (bits: (bucket: number) => boolean) => {
      const arr = new Uint8Array(32 * 32);
      for (let b = 0; b < 64; b++) {
        const val = bits(b) ? 235 : 25;
        for (let k = 0; k < 16; k++) {
          arr[b * 16 + k] = val;
        }
      }
      return arr;
    };

    let researchCalls = 0;
    const saveCalls: Array<{
      matchedExistingItemId: string | null;
      photoOnly?: boolean;
      sharpness: number;
      title: string;
    }> = [];

    function JunkDrawerHarness() {
      const [savedItems, setSavedItems] = useState<HistoryItem[]>([]);
      const [latestFind, setLatestFind] = useState<CompletedFindSummary | null>(null);
      const [queue] = useState(
        () =>
          new BackgroundResearchQueue({
            closerWaitMs: 4_000,
            getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
            researchFn: async ({ workingTitle }) => {
              researchCalls += 1;
              return {
                title: workingTitle,
                eraGuess: '1910s',
                visualSummary: workingTitle,
                authenticityStatus: 'Likely Authentic Original',
                ageAndAuthenticityScore: 30,
                conversationSparkScore: 22,
                historicalStoryScore: 16,
                historyScore: workingTitle === 'Brass Skeleton Key' ? 76 : 68,
                historicalStory: `Story of ${workingTitle}.`,
                groundingSources: [],
              };
            },
            saveFn: async ({ matchedExistingItemId, research, photos, photoOnly }) => {
              const sharpness = photos[0]?.sharpness ?? 0;
              saveCalls.push({
                matchedExistingItemId,
                photoOnly,
                sharpness,
                title: research.title,
              });
              const itemId =
                matchedExistingItemId ??
                (research.title === 'Brass Skeleton Key' ? 'tr_key' : 'tr_postcard');
              return {
                itemId,
                title: research.title,
                historyScore: research.historyScore,
                merged: Boolean(matchedExistingItemId),
                skippedDeleted: false,
                uploadedUrlByDataUrl: {},
              };
            },
            onItemSaved: ({ completedFind }) => {
              setLatestFind(completedFind);
              setSavedItems((prev) => {
                const existing = prev.find((t) => t.id === completedFind.id);
                const nextRecord: HistoryItem = existing
                  ? {
                      ...existing,
                      heroPhotoSharpness: Math.max(
                        existing.heroPhotoSharpness,
                        saveCalls[saveCalls.length - 1]?.sharpness ?? existing.heroPhotoSharpness
                      ),
                    }
                  : {
                      id: completedFind.id,
                      title: completedFind.title,
                      eraGuess: '1910s',
                      visualSummary: completedFind.title,
                      authenticityStatus: 'Likely Authentic Original',
                      historyScore: completedFind.historyScore,
                      houseRank: 1,
                      heroPhotoUrl: `${completedFind.id}.jpg`,
                      heroPhotoSharpness:
                        saveCalls[saveCalls.length - 1]?.sharpness ?? 52,
                      additionalPhotos: [],
                      historicalStory: `Story of ${completedFind.title}.`,
                      discoveredByUid: 'u1',
                      discoveredByName: 'Ben',
                      discoveredAtIso: '2026-12-26T19:00:00Z',
                      contributors: [],
                      groundingSources: [],
                    };
                return rankHouseItems([
                  ...prev.filter((t) => t.id !== completedFind.id),
                  nextRecord,
                ]);
              });
            },
          })
      );

      return (
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={savedItems}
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

    scoutMock
      .mockResolvedValueOnce({
        items: [
          {
            id: 'knife_1',
            label: 'Bone Pocket Knife',
            plainInstruction: 'Move closer or touch',
            interestReason: 'Pocket knife',
            box2d: [220, 100, 440, 380],
          },
          {
            id: 'postcard_1',
            label: '1912 Postcard',
            plainInstruction: 'Move closer or touch',
            interestReason: 'Old postcard',
            needsCloserLook: true,
            closerHint: 'Flip the postcard over to read the postmark.',
            box2d: [220, 560, 440, 880],
          },
          {
            id: 'key_1',
            label: 'Brass Skeleton Key',
            plainInstruction: 'Move closer or touch',
            interestReason: 'Vintage skeleton key',
            box2d: [580, 100, 800, 380],
          },
          {
            id: 'tin_1',
            label: 'Tin Button Box',
            plainInstruction: 'Move closer or touch',
            interestReason: 'Lithographed tin box',
            box2d: [580, 560, 800, 880],
          },
        ],
        roomSummary: 'Junk drawer with 4 finds',
        modelUsed: 'gemini-helium',
      })
      .mockResolvedValue({
        items: [
          {
            id: 'key_saved',
            label: 'Brass Skeleton Key',
            plainInstruction: 'Already saved',
            interestReason: 'Vintage skeleton key',
            matchedExistingItemId: 'tr_key',
            box2d: [580, 100, 800, 380],
          },
          {
            id: 'tin_2',
            label: 'Tin Button Box',
            plainInstruction: 'Move closer or touch',
            interestReason: 'Lithographed tin box',
            box2d: [580, 560, 800, 880],
          },
        ],
        roomSummary: 'Drawer pulled back',
        activeFocusRelation: 'pulled_back_exploring',
        modelUsed: 'gemini-helium',
      });

    simCamera.sharpness = 52;
    simCamera.gray64 = makeLampSceneGray(0, 0);
    simCamera.smallGray = makePatternGray((b) => b % 2 === 0);
    simCamera.frameId = 1;

    await act(async () => {
      root.render(<JunkDrawerHarness />);
    });

    // Advance so all 4 drawer tags render cleanly above the bottom bar.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
    });
    const drawerPills = Array.from(container.querySelectorAll('.world-tag-pill')) as HTMLButtonElement[];
    expect(drawerPills).toHaveLength(4);
    for (const pill of drawerPills) {
      expect(parseFloat(pill.style.top)).toBeLessThanOrEqual(68);
    }

    // Tap 1912 Postcard -> #1 thumbnail shows, waiting inside 4s closerWaitMs window (researchCalls still 0).
    const postcardHitbox = container.querySelector(
      '.world-tag-hitbox[aria-label="1912 Postcard"]'
    ) as HTMLButtonElement;
    await act(async () => {
      postcardHitbox.click();
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(container.querySelector('.captured-still-number')?.textContent).toBe('#1');
    expect(researchCalls).toBe(0);

    // Change mind after 1s and tap Brass Skeleton Key right beside it -> Postcard flushes immediately and BOTH save!
    const keyHitbox = container.querySelector(
      '.world-tag-hitbox[aria-label="Brass Skeleton Key"]'
    ) as HTMLButtonElement;
    await act(async () => {
      keyHitbox.click();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(researchCalls).toBe(2);
    expect(saveCalls.some((s) => s.title === '1912 Postcard')).toBe(true);
    expect(saveCalls.some((s) => s.title === 'Brass Skeleton Key' && s.sharpness === 52)).toBe(true);

    // Pull back slightly with a sharper camera frame (80 > 52 + 4) so active focus clears and Key shows #1 saved.
    simCamera.sharpness = 80;
    simCamera.smallGray = makePatternGray((b) => b < 32);
    simCamera.frameId = 9;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    const savedKeyPill = Array.from(container.querySelectorAll('.world-tag-pill')).find((el) =>
      el.textContent?.includes('Brass Skeleton Key')
    ) as HTMLButtonElement | undefined;
    expect(savedKeyPill).toBeTruthy();
    expect(savedKeyPill!.classList.contains('world-tag-completed')).toBe(true);

    // Tap #1 Brass Skeleton Key with sharper camera -> photoOnly upgrade saves WITHOUT re-running historian AI!
    await act(async () => {
      savedKeyPill!.click();
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(container.querySelector('.camera-guidance-heading')?.textContent).toBe(
      'Clearer Picture Saved: Brass Skeleton Key'
    );
    expect(researchCalls).toBe(2);
    expect(
      saveCalls.some(
        (s) => s.matchedExistingItemId === 'tr_key' && s.photoOnly === true && s.sharpness === 80
      )
    ).toBe(true);
  });

  it('switches between multiple grandparents houses cleanly from History List, outside-150m screen, and HouseGateScreen', async () => {
    const { HouseLeaderboardView } = await import('../components/HouseLeaderboardView');
    const { HouseGateScreen } = await import('../components/HouseGateScreen');

    const houseRose = {
      houseId: 'h_rose',
      nickname: "Grandma Rose's House",
      role: 'creator' as const,
      joinedAtIso: '2026-12-26T00:00:00Z',
    };
    const houseJoe = {
      houseId: 'h_joe',
      nickname: "Grandpa Joe's House",
      role: 'member' as const,
      joinedAtIso: '2026-12-26T01:00:00Z',
    };

    // 1. Outside-150m screen exposes "Join or Start Another House"
    simProximity.useReal = true;
    getCoordsMock.mockResolvedValue({ lat: 37.82, lng: -122.27 });
    checkProximityMock.mockResolvedValue({
      allowed: false,
      distanceMeters: 420,
      maxRadiusMeters: 150,
    });
    const onSwitchFromBlocked = vi.fn();
    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.82, lng: -122.27 }),
      researchFn: async () => {
        throw new Error('should not research');
      },
      saveFn: async () => {
        throw new Error('should not save');
      },
    });

    await act(async () => {
      root.render(
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={houseRose}
          items={[]}
          researchQueue={queue}
          latestCompletedFind={null}
          backgroundError={null}
          isActive={true}
          onClearBackgroundError={() => {}}
          onViewLeaderboard={() => {}}
          onOpenInvite={() => {}}
          onSwitchOrAddHouse={onSwitchFromBlocked}
        />
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const switchFromBlockedBtn = container.querySelector(
      '#btn-outside-switch-house'
    ) as HTMLButtonElement | null;
    expect(switchFromBlockedBtn).toBeTruthy();
    expect(switchFromBlockedBtn!.textContent).toBe('Join or Start Another House');
    await act(async () => {
      switchFromBlockedBtn!.click();
    });
    expect(onSwitchFromBlocked).toHaveBeenCalledTimes(1);

    // 2. History List renders accessible Family houses nav and switches in 1 tap
    const onSelectHouse = vi.fn();
    const onAddAnotherHouse = vi.fn();
    await act(async () => {
      root.render(
        <HouseLeaderboardView
          houseNickname={houseRose.nickname}
          items={[]}
          houses={[houseRose, houseJoe]}
          activeHouseId={houseRose.houseId}
          onSelectHouse={onSelectHouse}
          onAddAnotherHouse={onAddAnotherHouse}
          onLookAround={() => {}}
          onOpenInvite={() => {}}
        />
      );
    });

    const housesNav = container.querySelector('nav[aria-label="Family houses"]');
    expect(housesNav).toBeTruthy();
    const currentBtn = container.querySelector('#switch-house-h_rose') as HTMLButtonElement;
    expect(currentBtn.getAttribute('aria-current')).toBe('true');
    expect(currentBtn.textContent).toBe("Grandma Rose's House (Current)");

    const switchJoeBtn = container.querySelector('#switch-house-h_joe') as HTMLButtonElement;
    expect(switchJoeBtn.textContent).toBe("Switch to Grandpa Joe's House");
    await act(async () => {
      switchJoeBtn.click();
    });
    expect(onSelectHouse).toHaveBeenCalledWith(houseJoe);

    const addAnotherBtn = container.querySelector('#btn-add-another-house') as HTMLButtonElement;
    await act(async () => {
      addAnotherBtn.click();
    });
    expect(onAddAnotherHouse).toHaveBeenCalledTimes(1);

    // 3. HouseGateScreen allows 1-tap return to active house and opening any existing house
    const onCancel = vi.fn();
    const onSelectExisting = vi.fn();
    await act(async () => {
      root.render(
        <HouseGateScreen
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          busy={false}
          errorMessage={null}
          existingHouses={[houseRose, houseJoe]}
          activeHouse={houseRose}
          onSelectExistingHouse={onSelectExisting}
          onCancel={onCancel}
          onJoinHouse={() => {}}
          onCreateHouse={() => {}}
        />
      );
    });

    const backBtn = container.querySelector('#btn-cancel-house-gate') as HTMLButtonElement;
    expect(backBtn.textContent).toBe("Back to Grandma Rose's House");
    await act(async () => {
      backBtn.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);

    const openJoeBtn = container.querySelector('#open-house-h_joe') as HTMLButtonElement;
    expect(openJoeBtn.textContent).toBe("Open Grandpa Joe's House");
    await act(async () => {
      openJoeBtn.click();
    });
    expect(onSelectExisting).toHaveBeenCalledWith(houseJoe);
  });

  it('waits for camera motion to settle, blocks auto-lock when a handheld object is blurry in front of a sharp background, and replaces even a >=45 initial overview draft on same_item_better_overview', async () => {
    const savedCalls: Array<{
      replaceExistingHero?: boolean;
      photos: Array<{ dataUrl: string; sharpness: number; isDetail?: boolean }>;
    }> = [];
    const queue = new BackgroundResearchQueue({
      closerWaitMs: 0,
      getCoordsFn: async () => ({ lat: 37.77, lng: -122.41 }),
      researchFn: async ({ workingTitle }) => ({
        title: workingTitle,
        eraGuess: '1980s',
        visualSummary: 'Arched stained glass panel',
        authenticityStatus: 'Reproduction with a Great Story',
        ageAndAuthenticityScore: 20,
        conversationSparkScore: 31,
        historicalStoryScore: 18,
        historyScore: 69,
        historicalStory: 'Copper-foil stained glass panel.',
        groundingSources: [],
      }),
      saveFn: async ({ photos, replaceExistingHero }) => {
        savedCalls.push({
          replaceExistingHero,
          photos: photos.map((p) => ({
            dataUrl: p.dataUrl,
            sharpness: p.sharpness,
            isDetail: p.isDetail,
          })),
        });
        const uploadedUrlByDataUrl: Record<string, string> = {};
        for (const p of photos) {
          uploadedUrlByDataUrl[p.dataUrl] = `https://storage.example/${p.dataUrl}`;
        }
        return {
          itemId: 'tr_stained_glass',
          title: 'Stained Glass Panel',
          historyScore: 69,
          merged: savedCalls.length > 1,
          skippedDeleted: false,
          uploadedUrlByDataUrl,
        };
      },
    });

    // Pass 1: Background bookcase is sharp (frameSharpness 74), but the handheld item itself is motion-blurred (cropSharpness 18 < 25)!
    // Pass 2: Hand steadies on initial overview (cropSharpness 52 >= 45).
    // Pass 3: User tilts away glare for same_item_better_overview (cropSharpness 80) -> replaces the 52 draft in-place!
    scoutMock
      .mockResolvedValueOnce({
        items: [
          {
            id: 'panel_shaky_hand',
            label: 'Stained Glass Panel',
            plainInstruction: 'Hold steady',
            interestReason: 'Copper-foil stained glass',
            cropSharpness: 18,
            box2d: [140, 180, 860, 820], // large enough to auto-lock if sharp, but cropSharpness < 25!
          },
        ],
        roomSummary: 'Blurry item in front of sharp shelf',
        modelUsed: 'gemini-helium',
      })
      .mockResolvedValueOnce({
        items: [
          {
            id: 'panel_initial_52',
            label: 'Stained Glass Panel',
            plainInstruction: 'Hold steady',
            interestReason: 'Copper-foil stained glass',
            cropSharpness: 52,
            box2d: [140, 180, 860, 820],
          },
        ],
        roomSummary: 'Steady initial stained glass view',
        modelUsed: 'gemini-helium',
      })
      .mockResolvedValue({
        items: [
          {
            id: 'panel_crisp_80',
            label: 'Stained Glass Panel',
            plainInstruction: 'Hold steady',
            interestReason: 'Copper-foil stained glass',
            cropSharpness: 80,
            box2d: [130, 170, 870, 830],
          },
        ],
        roomSummary: 'Glare-free stained glass view',
        activeFocusRelation: 'same_item_better_overview',
        focusFeedback: 'Got a much clearer full picture of the stained glass.',
        modelUsed: 'gemini-helium',
      });

    simCamera.sharpness = 74.0;
    simCamera.frameId = 1;
    simCamera.gray64 = makeLampSceneGray(0, 0);

    await act(async () => {
      root.render(
        <CameraScanView
          user={{ uid: 'u1', displayName: 'Ben', email: 'ben@example.com' }}
          house={{
            houseId: 'h1',
            nickname: 'Starter House',
            role: 'creator',
            joinedAtIso: '2026-12-25T00:00:00Z',
          }}
          items={[]}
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

    // Keep moving the camera every 360ms tick (delta >= 12): must NOT fire scout while still moving!
    for (let step = 1; step <= 4; step++) {
      simCamera.gray64 = makeLampSceneGray(step % 2 === 0 ? 12 : -12, step % 2 === 0 ? 18 : -18);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(360);
      });
    }
    expect(scoutMock).not.toHaveBeenCalled();

    // Camera settles, Pass 1 returns cropSharpness 18 (even though frameSharpness is 74!):
    // Must stay in Exploring/guide-closer with "Hold steady a moment..." and NOT auto-lock onto blur!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
    });
    expect(scoutMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.captured-still-number')).toBeNull();
    expect(savedCalls).toHaveLength(0);
    expect(container.querySelector('.camera-guidance-text')?.textContent).toContain(
      'Hold steady a moment for a clear picture'
    );

    // Pass 2 (after 2.8s exploring cooldown): object steadies (cropSharpness 52) -> auto-locks #1!
    simCamera.frameId = 2;
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) =>
      Math.floor(i / 16) % 2 === 0 ? 235 : 25
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_200);
    });
    expect(scoutMock).toHaveBeenCalledTimes(2);
    expect(
      Array.from(container.querySelectorAll('.captured-still-number')).map((el) => el.textContent)
    ).toEqual(['#1']);
    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0].photos[0].sharpness).toBe(52);

    // Pass 3: User tilts away glare (same_item_better_overview, cropSharpness 80) -> replaces #1 in-place
    // and passes replaceExistingHero: true even though Shot #1 scored 52 (>= 45)!
    simCamera.frameId = 3;
    simCamera.smallGray = new Uint8Array(32 * 32).map((_, i) => (i > 512 ? 235 : 25));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(
      Array.from(container.querySelectorAll('.captured-still-number')).map((el) => el.textContent)
    ).toEqual(['#1']);
    expect(savedCalls.length).toBeGreaterThanOrEqual(2);
    const finalCall = savedCalls[savedCalls.length - 1];
    expect(finalCall.replaceExistingHero).toBe(true);
    expect(finalCall.photos).toEqual([
      {
        dataUrl: 'data:image/jpeg;base64,frame_3',
        sharpness: 80,
        isDetail: false,
      },
    ]);
  });
});
