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
});
