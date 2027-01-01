import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { liveCardValues } from '../src/card/cardValues.js';

describe('liveCardValues', () => {
  it('reports the current LP mark plus unclaimed fees against recorded deposits', () => {
    assert.deepEqual(
      liveCardValues({ currentValueUsd: 400, unclaimedFeesUsd: 3.5, depositsUsd: 380 }),
      {
        state: 'LIVE POSITION',
        netProfitUsd: 23.5,
        pnlPct: 6.184210526315789,
        totalValueUsd: 403.5,
        valueUsd: 400,
        feeUsd: 3.5,
      },
    );
  });

  it('does not call the entire live balance profit when no deposit was recorded', () => {
    assert.deepEqual(
      liveCardValues({ currentValueUsd: 400, unclaimedFeesUsd: 3.5, depositsUsd: 0 }),
      {
        state: 'LIVE POSITION',
        netProfitUsd: null,
        pnlPct: null,
        totalValueUsd: 403.5,
        valueUsd: 400,
        feeUsd: 3.5,
      },
    );
  });

  it('keeps a loss negative', () => {
    const result = liveCardValues({ currentValueUsd: 90, unclaimedFeesUsd: 0, depositsUsd: 100 });
    assert.equal(result.netProfitUsd, -10);
    assert.equal(result.pnlPct, -10);
  });
});
