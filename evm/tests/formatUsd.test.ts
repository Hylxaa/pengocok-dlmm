import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatUsd } from '../src/price/dexscreener.js';

describe('formatUsd', () => {
  it('renders exact zero as $0 instead of a wall of decimals', () => {
    assert.equal(formatUsd(0), '$0');
    assert.equal(formatUsd(-0), '$0');
  });

  it('keeps normal amounts at two decimals', () => {
    assert.equal(formatUsd(400), '$400.00');
    assert.equal(formatUsd(3.5), '$3.50');
    assert.equal(formatUsd(1.0), '$1.00');
  });

  it('compacts thousands and millions', () => {
    assert.equal(formatUsd(1234.56), '$1.23k');
    assert.equal(formatUsd(2_500_000), '$2.50M');
  });

  it('keeps sub-dollar dust legible without trailing zero noise', () => {
    assert.equal(formatUsd(0.5), '$0.50');
    assert.equal(formatUsd(0.0234), '$0.0234');
    assert.equal(formatUsd(0.012), '$0.012');
  });

  it('never collapses real dust to a bare $0', () => {
    assert.equal(formatUsd(0.000004), '$0.000004');
    assert.notEqual(formatUsd(0.000004), '$0');
  });

  it('signs negatives', () => {
    assert.equal(formatUsd(-12.5), '-$12.50');
    assert.equal(formatUsd(-0.0234), '-$0.0234');
  });

  it('reports a non-numeric amount as unavailable', () => {
    assert.equal(formatUsd(Number.NaN), 'n/a');
  });
});
