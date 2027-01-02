import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ladderDetailBlock, rangeBar, repoLadderResult, rungState, rungTable } from '../src/bot/ladderView.js';

describe('ladder views (friend-bot layout)', () => {
  it('rung state: filled / partial / waiting from the deposit share left', () => {
    assert.equal(rungState(0), 'filled');
    assert.equal(rungState(0.5), 'partial');
    assert.equal(rungState(1), 'waiting');
  });

  it('detail block: claimed fee, tangga count, fill progress, one row per rung', () => {
    const t = ladderDetailBlock({
      strategy: 'Bid-Ask',
      claimedUsd: 5.71,
      rungs: [
        { nearPct: 5.8, farPct: 38.1, usd: 35.4, state: 'filled' },
        { nearPct: 38.1, farPct: 43.4, usd: 97.8, state: 'partial' },
        { nearPct: 43.4, farPct: 118.2, usd: 148.85, state: 'waiting' },
      ],
    });
    assert.equal(
      t,
      '💰 Fee sudah diklaim: $5.71\n\n🪜 BID-ASK · 3 tangga\nTerisi 1/3 · tangga 2 lagi terisi\n\n' +
        ' 1  5.8–38.1%  $35.40  ✅ terisi\n 2  38.1–43.4%  $97.80  🔄 sebagian\n 3  43.4–118.2%  $148.85  ⏳ menunggu',
    );
    assert.equal(rungTable([{ nearPct: 0, farPct: 1, usd: 1, state: 'waiting' }]).filling, null);
  });

  it('range bar: left = drop to the floor, right = rise to the ceiling, from the current price', () => {
    assert.equal(rangeBar({ low: 53, high: 153, current: 100, width: 11 }), '−47% ▬▬▬▬▬●▬▬▬▬▬ 53%');
    // price above the range: dot pinned right, right side negative
    assert.match(rangeBar({ low: 10, high: 50, current: 100, width: 5 }), /^−90% ▬▬▬▬● −50%$/);
  });

  it('reposition result (ladder): received, fee kept, rung rows with ids, modal, one tx per step', () => {
    const r = repoLadderResult({
      name: 'GOOSE',
      strategy: 'Bid-Ask · 3 rung',
      received: '302.01158 USDC',
      feeKept: '4.318823 USDC',
      modal: '297.692757 USDC ($297.69)',
      rungs: [
        { nearPct: 0.9, farPct: 53.6, usd: 49.6, state: 'waiting', tokenId: '3414553', amountText: '49.615459 USDC' },
        { nearPct: 53.6, farPct: 133.7, usd: 99.2, state: 'waiting', tokenId: '3414554', amountText: '99.230919 USDC' },
      ],
      exitTx: 'https://x/tx/1',
      deployTx: 'https://x/tx/2',
    });
    assert.match(r, /^✅ <b>Reposition success<\/b> · GOOSE · Bid-Ask · 3 rung\n────────────\nDiterima  <b>302\.01158 USDC<\/b>\nFee       4\.318823 USDC tetap di wallet\n/);
    assert.match(r, / 1 {2}0\.9–53\.6% {2}49\.615459 USDC {2}#3414553\n 2 {2}53\.6–133\.7% {2}99\.230919 USDC {2}#3414554/);
    assert.match(r, /Modal {5}<b>297\.692757 USDC \(\$297\.69\)<\/b>\nTx: <a href="https:\/\/x\/tx\/1">exit<\/a> · <a href="https:\/\/x\/tx\/2">mint<\/a>$/);
  });
});

describe('mint / reposition preview: mcap band per rung', () => {
  it('always low → high, whichever tick is nearer to the price', async () => {
    const { ladderMcapBand } = await import('../src/chain/v4.js');
    assert.equal(ladderMcapBand(1_590_000, 1_020_000), '1.02M–1.59M');
    assert.equal(ladderMcapBand(716_000, 1_020_000), '716k–1.02M');
    assert.equal(ladderMcapBand(null, 1), '?');
  });
});
