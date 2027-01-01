import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatPriceRangeBar, formatRangeGauge } from '../src/chain/rangeGauge.js';

describe('formatRangeGauge', () => {
  it('places an in-range marker proportionally', () => {
    assert.equal(
      formatRangeGauge({ tickLower: 100, tickUpper: 200, currentTick: 125, width: 10 }),
      'LOW ├──●───────┤ HIGH · 🟢 IN 25%',
    );
  });

  it('marks a price below the range', () => {
    assert.equal(
      formatRangeGauge({ tickLower: 100, tickUpper: 200, currentTick: 99, width: 10 }),
      '● BELOW · LOW ├──────────┤ HIGH · 🔴 OUT',
    );
  });

  it('marks a price above the range', () => {
    assert.equal(
      formatRangeGauge({ tickLower: 100, tickUpper: 200, currentTick: 200, width: 10 }),
      'LOW ├──────────┤ HIGH · ABOVE ● · 🔴 OUT',
    );
  });

  it('never labels an in-range tick as 100 percent', () => {
    assert.equal(
      formatRangeGauge({ tickLower: 0, tickUpper: 1_000, currentTick: 999, width: 10 }),
      'LOW ├─────────●┤ HIGH · 🟢 IN 99%',
    );
  });

  it('returns unavailable for invalid boundaries', () => {
    assert.equal(
      formatRangeGauge({ tickLower: 100, tickUpper: 100, currentTick: 100 }),
      'Range chart unavailable',
    );
  });
});

describe('formatPriceRangeBar', () => {
  const label = (price: number) => price.toFixed(2);

  it('draws a price track with a proportional in-range marker', () => {
    assert.equal(
      formatPriceRangeBar({ low: 10, high: 20, current: 15, formatLabel: label, width: 5 }),
      '10.00 ▬▬●▬▬ 20.00',
    );
  });

  it('pins a below-range marker outside the left boundary', () => {
    assert.equal(
      formatPriceRangeBar({ low: 10, high: 20, current: 5, formatLabel: label, width: 5 }),
      '● 10.00 ▬▬▬▬▬ 20.00',
    );
  });

  it('pins an above-range marker outside the right boundary', () => {
    assert.equal(
      formatPriceRangeBar({ low: 10, high: 20, current: 25, formatLabel: label, width: 5 }),
      '10.00 ▬▬▬▬▬ 20.00 ●',
    );
  });
});
