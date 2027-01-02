import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createPanelRows,
  createRangeLabel,
  doubleQuoteNeedRaw,
  initOffsetLabel,
  parseInitPriceInput,
  quotePerMemeAtTick,
  tickForQuotePerMeme,
} from '../src/bot/createPool.js';

const base = {
  side: 'quote' as const,
  quoteSym: 'USDC',
  tokenSym: 'HYDRA',
  hasToken: false,
  amountPresets: [200, 300, 500, 750],
  sizeMode: 'fixed' as const,
  fixedAmount: 200,
  balancePercent: 100,
  rangePresets: [30, 50, 80],
  rangePick: 80,
};

describe('create v4 panel', () => {
  it('rows in the reference order: amounts, custom, range, side, create, edit, cancel', () => {
    const rows = createPanelRows(base);
    assert.deepEqual(rows[0]!.map((b) => b.text), ['✓ 200 USDC', '300 USDC', '500 USDC', '750 USDC']);
    assert.equal(rows[1]![0]!.text, '✏️ Custom amount');
    assert.deepEqual(rows[2]!.map((b) => b.text), ['-30%', '-50%', '✓ -80%', 'Max -100%', '∞'], 'Pulse range labels, not 0→X%');
    assert.deepEqual(rows[3]!.map((b) => b.text), ['✓ USDC side'], 'no token: quote side only');
    assert.deepEqual(rows[4]!.map((b) => b.cb), ['createv4:go', 'cv4:refresh']);
    assert.deepEqual(rows[5]!.map((b) => b.text), ['✏️ Range', '✏️ Init price', '💱 Change fee', '🔁 Pair with…']);
    assert.deepEqual(rows[6]!.map((b) => b.cb), ['createv4:cancel']);
    for (const b of rows.flat()) assert.ok(Buffer.byteLength(`e:${b.cb}`) <= 64);
  });
  it('token held: token side + double unlock, amounts become % of the bag', () => {
    const t = createPanelRows({ ...base, hasToken: true, side: 'token', sizeMode: 'percent', balancePercent: 50 });
    assert.deepEqual(t[0]!.map((b) => b.text), ['25%', '✓ 50%', '75%', '100%']);
    assert.deepEqual(t[2]!.map((b) => b.text), ['+30%', '+50%', '✓ +80%', 'Max -100%', '∞']);
    const d = createPanelRows({ ...base, hasToken: true, side: 'double', sizeMode: 'percent', rangePick: 100 });
    assert.deepEqual(d[2]!.map((b) => b.text), ['±30%', '±50%', '±80%', '✓ Full range']);
    assert.deepEqual(t[3]!.map((b) => b.text), ['USDC side', '✓ HYDRA side', 'Double']);
    assert.equal(createRangeLabel('double', 40), '±40%');
    assert.equal(createRangeLabel('double', 100), 'Full range');
  });
  it('price <-> tick round trip for both token orders and decimals', () => {
    for (const p of [1.491e-4, 3.2e-9, 0.75, 2400]) {
      for (const memeIs0 of [true, false]) {
        const t = tickForQuotePerMeme(p, memeIs0, 18, 6);
        const back = quotePerMemeAtTick(t, memeIs0, 18, 6);
        assert.ok(Math.abs(back / p - 1) < 2e-4, `${p} ${memeIs0} -> ${back}`);
      }
    }
  });
  it('init price input and label', () => {
    assert.deepEqual(parseInitPriceInput('0.000147'), { price: 0.000147 });
    assert.deepEqual(parseInitPriceInput('-2%'), { pct: -2 });
    assert.equal(parseInitPriceInput('abc'), null);
    assert.equal(initOffsetLabel(0.99, 1), '1% below market');
    assert.equal(initOffsetLabel(1.03, 1), '3% above market');
    assert.equal(initOffsetLabel(1, 1), 'at market');
  });
  it('double side quote need is positive inside the range, 0 outside', () => {
    assert.ok(doubleQuoteNeedRaw(1e21, 0, -2000, 2000, true) > 0);
    assert.equal(doubleQuoteNeedRaw(1e21, 3000, -2000, 2000, true), 0);
  });
});
