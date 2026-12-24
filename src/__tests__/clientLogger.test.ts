import { describe, expect, it, vi } from 'vitest';
import { DiagnosticBatcher, type DiagnosticBatchPayload } from '../services/clientLogger';

describe('DiagnosticBatcher anti-flood guarantees', () => {
  it('suppresses duplicate fingerprints within 60s and reports repeatCount on next send', () => {
    let fakeNow = 10_000;
    const sent: DiagnosticBatchPayload[] = [];
    const batcher = new DiagnosticBatcher({
      dedupeWindowMs: 60_000,
      debounceMs: 50,
      now: () => fakeNow,
      send: (p) => {
        sent.push(p);
      },
      getEnv: () => ({ ua: 'test', screen: '375x667', online: true }),
    });

    expect(batcher.record('warn', 'scout_stall', 'stalled')).toBe(true);
    expect(batcher.record('warn', 'scout_stall', 'stalled')).toBe(false);
    expect(batcher.record('warn', 'scout_stall', 'stalled')).toBe(false);
    expect(batcher.flush()).toBe(true);

    expect(sent).toHaveLength(1);
    expect(sent[0].events).toHaveLength(1);
    expect(sent[0].events[0].repeatCount).toBeUndefined();

    // Still inside 60s window -> suppressed.
    fakeNow += 30_000;
    expect(batcher.record('warn', 'scout_stall', 'stalled')).toBe(false);
    expect(batcher.flush()).toBe(false);

    // After 60s window -> emits once with repeatCount=3 (all 3 suppressed duplicates).
    fakeNow += 31_000;
    expect(batcher.record('warn', 'scout_stall', 'stalled')).toBe(true);
    expect(batcher.flush()).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[1].events[0].repeatCount).toBe(3);

    batcher.dispose();
  });

  it('caps burst floods at maxBatchesPerWindow and maxEventsPerBatch', () => {
    let fakeNow = 100_000;
    const sendSpy = vi.fn();
    const batcher = new DiagnosticBatcher({
      dedupeWindowMs: 60_000,
      debounceMs: 50,
      maxEventsPerBatch: 10,
      maxBatchesPerWindow: 4,
      rateWindowMs: 60_000,
      maxBatchesPerSession: 25,
      now: () => fakeNow,
      send: sendSpy,
      getEnv: () => ({ ua: 'test', screen: '375x667', online: true }),
    });

    // Simulate 50 unique errors split across 5 flushed batches within 5 seconds.
    for (let batch = 0; batch < 5; batch++) {
      for (let i = 0; i < 12; i++) {
        batcher.record('error', `ctx_${batch}_${i}`, `msg_${i}`);
      }
      batcher.flush();
      fakeNow += 500;
    }

    // Only 4 batches allowed per 60s window, each capped at 10 events.
    expect(sendSpy).toHaveBeenCalledTimes(4);
    for (const call of sendSpy.mock.calls) {
      expect(call[0].events.length).toBeLessThanOrEqual(10);
    }

    batcher.dispose();
  });
});
