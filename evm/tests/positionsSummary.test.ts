import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatPositionsSummary,
  positionButtonLabel,
  type SummaryPosition,
} from '../src/bot/positionsSummary.js';

const position = (over: Partial<SummaryPosition> = {}): SummaryPosition => ({
  label: 'PRINTER/USDG',
  rungs: 1,
  valueUsd: 400.52,
  depositsUsd: 402.3,
  feesUsd: 3.5,
  inRange: true,
  ...over,
});

const summary = (over: Partial<Parameters<typeof formatPositionsSummary>[0]> = {}) =>
  formatPositionsSummary({
    chainName: 'Robinhood',
    updatedAt: '07:49:41',
    positions: [
      position({ valueUsd: 400.52, depositsUsd: 402.3, feesUsd: 3.5 }),
      position({ label: 'HOPIUM/ETH', valueUsd: 242.56, depositsUsd: 244.1, feesUsd: 1.59 }),
    ],
    ...over,
  });

describe('formatPositionsSummary', () => {
  it('puts the figures in a monospace block so the columns actually line up', () => {
    assert.equal(
      summary(),
      [
        '📈 <b>Positions</b> · Robinhood',
        '2 posisi',
        '',
        '<pre>Nilai  $643.08',
        'Modal  $646.40',
        'Fees   $5.09',
        'PnL    $1.77  (+0.27%)</pre>',
        'Ketuk salah satu untuk detail · 07:49:41',
      ].join('\n'),
    );
  });

  it('matches the reference: losing portfolio, tiny PnL keeps its digits', () => {
    const text = summary({ positions: [position({ valueUsd: 299.999999, depositsUsd: 300, feesUsd: 0 })] });
    assert.match(text, /^📉 <b>Positions<\/b> · Robinhood\n1 posisi\n/);
    assert.match(text, /PnL    \$-0\.000001  \(-0\.00%\)<\/pre>/);
  });

  it('counts one logical position per ladder, not per rung', () => {
    const text = summary({ positions: [position({ rungs: 5 })] });
    assert.match(text, /^📈 <b>Positions<\/b> · Robinhood\n1 posisi\n/);
  });

  it('signs a losing portfolio without doubling the minus', () => {
    const text = summary({ positions: [position({ valueUsd: 90, depositsUsd: 100, feesUsd: 0 })] });
    assert.match(text, /PnL {4}\$-10\.00 {2}\(-10\.00%\)/);
  });

  it('refuses to report PnL as the balance when no cost basis was recorded', () => {
    // deposits=0 makes value+fees-deposits collapse into the balance itself, which reads
    // as a huge fake profit — the only honest answer is that PnL is unknown.
    const text = summary({ positions: [position({ valueUsd: 90, depositsUsd: 0, feesUsd: 1.5 })] });
    assert.match(text, /PnL {4}—<\/pre>/);
    assert.doesNotMatch(text, /\$91\.50/);
    assert.doesNotMatch(text, /%/);
    assert.match(text, /Fees {3}\$1\.50/);
  });

  it('still reports PnL when at least one position has a cost basis', () => {
    const text = summary({
      positions: [
        position({ valueUsd: 90, depositsUsd: 0, feesUsd: 0 }),
        position({ valueUsd: 110, depositsUsd: 100, feesUsd: 0 }),
      ],
    });
    assert.match(text, /PnL/);
    assert.doesNotMatch(text, /—/);
  });

  it('escapes a hostile chain name instead of emitting raw markup', () => {
    const text = summary({ chainName: '<b>x' });
    assert.match(text, /Positions<\/b> · &lt;b&gt;x/);
    assert.doesNotMatch(text, /<b>x/);
  });
});

describe('positionButtonLabel', () => {
  it('reference layout: out-of-range distance, token, value, PnL %', () => {
    assert.equal(
      positionButtonLabel(position({ label: 'CURL', valueUsd: 300, inRange: false, outOfRangePct: 12.1, pnlPct: -0.0000003 })),
      '🔴 12.1% CURL · $300.00 -0.0%',
    );
  });

  it('in range: green dot, no distance', () => {
    assert.equal(
      positionButtonLabel(position({ label: 'CURL', valueUsd: 300, inRange: true, pnlPct: 2.34 })),
      '🟢 CURL · $300.00 +2.3%',
    );
  });

  it('tags a ladder with its rung count', () => {
    assert.equal(
      positionButtonLabel(position({ label: 'CURL', rungs: 5, valueUsd: 1234.5 })),
      '🟢 CURL 🪜5 · $1.23k',
    );
  });
});
