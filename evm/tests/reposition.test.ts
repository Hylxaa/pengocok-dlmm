import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  defaultRepoChoice,
  repoConfirmText,
  repoResultText,
  repoSide,
  spanTicks,
  widthPercentForSpan,
} from '../src/bot/repositionPlan.js';
import { CALLBACK_RE } from '../../gateway/policy.js';

const m = (tickLower: number, tickUpper: number, currentTick: number) => ({
  tickLower, tickUpper, currentTick, token0: '0xT0', token1: '0xT1', symbol0: 'USDG', symbol1: 'NANA',
});

describe('reposition (EVM, same concept as Solana)', () => {
  it('only out of range: price above = holds token1, below = holds token0, inside = null', () => {
    assert.equal(repoSide([m(100, 200, 250)])?.held, 'token1');
    assert.equal(repoSide([m(100, 200, 50)])?.held, 'token0');
    assert.equal(repoSide([m(100, 200, 150)]), null);
    // ladder: in range if the price sits anywhere inside the union
    assert.equal(repoSide([m(100, 200, 250), m(200, 300, 250)]), null);
    assert.equal(repoSide([m(100, 200, 350), m(200, 300, 350)])?.symbol, 'NANA');
  });

  it('same width = same tick span (ladder = union of rungs)', () => {
    assert.equal(spanTicks([m(409829, 414274, 0), m(414274, 417830, 0), m(417830, 422275, 0)]), 12446);
    // mint side: ceil(ticksForPriceRatio) must land exactly on the old span (no extra spacing)
    for (const span of [4445, 12446, 889, 5334]) {
      const w = widthPercentForSpan(span);
      assert.equal(Math.ceil(Math.abs(Math.log(1 - w / 100) / Math.log(1.0001))), span, String(span));
    }
  });

  it('default keeps the old shape: ladder -> Bid-Ask same rungs, single -> Spot, all amount', () => {
    assert.deepEqual(defaultRepoChoice(3, 'v4'), { strategy: 'bidask', rungs: 3, width: 'same', pct: 100 });
    assert.equal(defaultRepoChoice(1, 'v4').strategy, 'spot');
    assert.equal(defaultRepoChoice(3, 'v3').strategy, 'spot');
  });

  it('confirm + result screens are short and pro', () => {
    const side = repoSide([m(100, 200, 250)])!;
    const c = repoConfirmText({ name: 'NANA', tag: '🪜×3', side, choice: defaultRepoChoice(3, 'v4'), span: 100 });
    assert.match(c, /^♻️ <b>Reposition<\/b> · NANA 🪜×3\n────────────\nOut of range · isinya NANA/);
    assert.match(c, /Strategy  <b>Bid-Ask · 3 rung<\/b>/);
    assert.match(c, /Amount    <b>Semua NANA hasil posisi lama<\/b>/);
    // refresh stamp (WIB) so a refresh never sends the exact same message
    const at = repoConfirmText({ name: 'N', tag: '#1', side, choice: defaultRepoChoice(1, 'v4'), span: 10, now: new Date('2027-01-01T12:00:05Z') });
    assert.match(at, /🕐 <i>19:00:05 WIB<\/i>$/);
    const r = repoResultText({ name: 'NANA', symbol: 'NANA', tag: '#9', exitTx: 'https://x/tx/1', deployTx: 'https://x/tx/2' });
    assert.match(r, /^✅ <b>Reposition success<\/b> · NANA/);
    assert.match(r, /Tx: <a href="https:\/\/x\/tx\/1">exit<\/a> · <a href="https:\/\/x\/tx\/2">deploy<\/a>/);
  });

  it('every reposition callback fits Telegram (64) and the gateway filter', () => {
    const id = 'v4:uni:18446744073709551615';
    for (const cb of [`repo:${id}`, `rpa:${id}`, `rpg:${id}`, `rps:bidask:${id}`, `rpn:10:${id}`, `rpw:same:${id}`, `rpw:80:${id}`, `rpm:100:${id}`]) {
      assert.ok(cb.length <= 64, cb);
      assert.match(cb, CALLBACK_RE);
    }
  });
});
