import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeSingleSidedRange } from '../src/chain/ticks.js';
import { parseWidthPercent } from '../src/db/index.js';

const spacing = 200;

function nearestUsable(tick: number, s: number): number {
  return Math.round(tick / s) * s;
}

describe('Max width (range reaching price 0)', () => {
  it('clamps a below-market range to the minimum tick at width 100', () => {
    const r = computeSingleSidedRange({
      currentTick: 100_000,
      tickSpacing: spacing,
      widthPercent: 100,
      depositIsToken0: false,
    });
    assert.equal(r.side, 'below');
    assert.equal(r.tickLower, nearestUsable(-887272, spacing));
    assert.ok(r.tickUpper <= 100_000, 'near edge stays at/below market');
  });

  it('clamps an above-market range to the maximum tick at width 100', () => {
    const r = computeSingleSidedRange({
      currentTick: 100_000,
      tickSpacing: spacing,
      widthPercent: 100,
      depositIsToken0: true,
    });
    assert.equal(r.side, 'above');
    assert.equal(r.tickUpper, nearestUsable(887272, spacing));
    assert.ok(r.tickLower > 100_000, 'near edge stays above market');
  });

  it('still rejects widths beyond 100', () => {
    assert.throws(
      () =>
        computeSingleSidedRange({
          currentTick: 0,
          tickSpacing: spacing,
          widthPercent: 101,
          depositIsToken0: false,
        }),
      /widthPercent/,
    );
  });
});

describe('parseWidthPercent accepts 100 as Max', () => {
  it('parses exactly 100', () => {
    assert.equal(parseWidthPercent(100), 100);
    assert.equal(parseWidthPercent('100'), 100);
  });

  it('keeps rejecting zero, negatives, and >100', () => {
    assert.equal(parseWidthPercent(0), 20);
    assert.equal(parseWidthPercent(-5), 20);
    assert.equal(parseWidthPercent(100.5), 20);
    assert.equal(parseWidthPercent(150), 20);
  });
});
