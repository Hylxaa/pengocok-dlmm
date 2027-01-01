import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LiveRangeSessions } from '../src/bot/liveRangeSessions.js';

type Timer = { fn: () => void; delay: number; cleared: boolean };

function scheduler() {
  const timers: Timer[] = [];
  return {
    timers,
    setTimeout: (fn: () => void, delay: number) => {
      const timer = { fn, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer: Timer) => {
      timer.cleared = true;
    },
  };
}

describe('LiveRangeSessions', () => {
  it('schedules the next tick only after the current tick resolves', async () => {
    const clock = scheduler();
    let resolveTick: (() => void) | undefined;
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 300_000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    const starting = sessions.start(1, () => new Promise<void>((resolve) => (resolveTick = resolve)));
    assert.equal(clock.timers.length, 0);
    resolveTick?.();
    await starting;
    assert.equal(clock.timers.length, 1);
    const timer = clock.timers[0];
    assert.ok(timer);
    assert.equal(timer.delay, 10_000);
  });

  it('can delay its first tick to avoid immediately re-fetching a freshly rendered message', async () => {
    const clock = scheduler();
    let calls = 0;
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 300_000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    await sessions.startAfterInterval(1, async () => {
      calls++;
    });
    assert.equal(calls, 0);
    assert.equal(clock.timers.length, 1);

    const timer = clock.timers[0];
    assert.ok(timer);
    await timer.fn();
    assert.equal(calls, 1);
  });

  it('replaces the previous session for the same chat', async () => {
    const clock = scheduler();
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 300_000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    await sessions.start(1, async () => undefined);
    const first = clock.timers[0];
    assert.ok(first);
    await sessions.start(1, async () => undefined);
    assert.equal(first.cleared, true);
    assert.equal(sessions.has(1), true);
  });

  it('clears a timer when manually stopped', async () => {
    const clock = scheduler();
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 300_000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    await sessions.start(1, async () => undefined);
    const timer = clock.timers[0];
    assert.ok(timer);
    assert.equal(sessions.stop(1), true);
    assert.equal(timer.cleared, true);
    assert.equal(sessions.has(1), false);
  });

  it('does not schedule beyond the duration limit', async () => {
    const clock = scheduler();
    let now = 0;
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 15_000,
      now: () => now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    await sessions.start(1, async () => undefined);
    now = 16_000;
    const timer = clock.timers[0];
    assert.ok(timer);
    await timer.fn();
    await Promise.resolve();
    assert.equal(sessions.has(1), false);
    assert.equal(clock.timers.length, 1);
  });

  it('runs the expiry callback when the duration limit is reached', async () => {
    const clock = scheduler();
    let now = 0;
    let expired = 0;
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 15_000,
      now: () => now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    await sessions.start(1, async () => undefined, async () => {
      expired++;
    });
    now = 16_000;
    const timer = clock.timers[0];
    assert.ok(timer);
    await timer.fn();
    await Promise.resolve();
    assert.equal(expired, 1);
  });

  it('expires immediately when a completed tick crosses the duration limit', async () => {
    const clock = scheduler();
    let now = 0;
    let expired = 0;
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 15_000,
      now: () => now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    await sessions.start(1, async () => {
      now = 16_000;
    }, async () => {
      expired++;
    });
    assert.equal(expired, 1);
    assert.equal(sessions.has(1), false);
    assert.equal(clock.timers.length, 0);
  });

  it('removes the session when a tick fails', async () => {
    const clock = scheduler();
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 300_000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    await sessions.start(1, async () => {
      throw new Error('rpc failed');
    });
    assert.equal(sessions.has(1), false);
    assert.equal(clock.timers.length, 0);
  });

  it('aborts an in-flight tick when stopped', async () => {
    const clock = scheduler();
    let signal: AbortSignal | undefined;
    let resolveTick: (() => void) | undefined;
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 300_000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    const starting = sessions.start(1, async (liveSignal) => {
      signal = liveSignal;
      await new Promise<void>((resolve) => (resolveTick = resolve));
    });
    sessions.stop(1);
    assert.equal(signal?.aborted, true);
    resolveTick?.();
    await starting;
    assert.equal(clock.timers.length, 0);
  });

  it('does not run a queued first tick after its session is stopped', async () => {
    const clock = scheduler();
    let calls = 0;
    const sessions = new LiveRangeSessions({
      intervalMs: 10_000,
      durationMs: 300_000,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    await sessions.startAfterInterval(1, async () => {
      calls++;
    });
    const timer = clock.timers[0];
    assert.ok(timer);
    sessions.stop(1);
    await timer.fn();
    assert.equal(calls, 0);
  });
});
