import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { txA, txLineHtml, txStepsHtml, escHtml, closeCaption, liveCaption } from '../src/bot/txLinks.js';
import { formatAggregatedResult } from '../src/chain/aggregate.js';

describe('short tx links (EVM result messages)', () => {
  it('one short link per action (the last tx), none = null', () => {
    assert.equal(txLineHtml(['https://basescan.org/tx/0xa']), 'Tx: <a href="https://basescan.org/tx/0xa">tx</a>');
    assert.equal(txLineHtml(['https://x/tx/1', null, 'https://x/tx/2']), 'Tx: <a href="https://x/tx/2">tx</a>');
    assert.equal(txLineHtml([]), null);
  });
  it('escapes labels and urls for HTML parse mode', () => {
    assert.equal(escHtml('A<B&"'), 'A&lt;B&amp;&quot;');
    assert.equal(txA('https://x/?a=1&b=2', 'U<'), '<a href="https://x/?a=1&amp;b=2">U&lt;</a>');
  });
  it('swap / bridge result shows short links, never a bare explorer URL', () => {
    const out = formatAggregatedResult(
      { provider: 'relay', originTxs: [{ chainId: 8453, hash: '0x1', link: 'https://basescan.org/tx/0x1' }], destTxHashes: ['0x2'] } as never,
      { fromChain: 8453, toChain: 56, amountInFormatted: '1', amountOutFormatted: '0.99', from: { symbol: 'ETH' }, to: { symbol: 'B<NB' } } as never,
    );
    assert.match(out, /^✅ <b>Bridge success<\/b> · 1 ETH → ~0\.99 B&lt;NB\n/);
    // one Tx line, one link per leg
    assert.match(out, /\nTx: <a href="https:\/\/basescan\.org\/tx\/0x1">bridge<\/a> · <a href="https:\/\/bscscan\.com\/tx\/0x2">dest<\/a>$/);
    assert.equal(out.match(/<a /g)!.length, 2);
    assert(!/^https?:/m.test(out));
  });
  it('close card caption: ladder head, Diterima / Nilai, tx link instead of "Bukti", no "Cara"', () => {
    const c = closeCaption({
      rungs: 3,
      tokenId: '9',
      received: '238.119499 USDC + 204888.105888 GOOSE',
      valueUsd: '$296.76',
      txUrls: ['https://basescan.org/tx/0xa', 'https://basescan.org/tx/0xa'],
    });
    assert.equal(
      c,
      '✅ <b>Ladder ditutup</b> · 3 rung\n────────────\n' +
        'Diterima  <b>238.119499 USDC + 204888.105888 GOOSE</b>\nNilai     <b>$296.76</b>\n' +
        'Tx: <a href="https://basescan.org/tx/0xa">tx</a>',
    );
    assert(!/Cara|Bukti/.test(c));
    const single = closeCaption({ rungs: 1, tokenId: '42', valueUsd: null, txUrls: [] });
    assert.equal(single, '✅ <b>Posisi ditutup</b> · #42\n────────────');
  });
  it('close + zapout is one tidy caption: Sold line and one Tx line (exit · swap)', () => {
    const c = closeCaption({
      rungs: 3,
      tokenId: '9',
      valueUsd: '$240.00',
      txUrls: ['https://basescan.org/tx/0xa', 'https://basescan.org/tx/0xb'],
      sold: ['NEWEDEN → ETH'],
      swapTxs: ['https://basescan.org/tx/0xs'],
      notes: [],
    });
    const lines = c.split('\n');
    assert.equal(lines.at(-2), 'Sold      <b>NEWEDEN → ETH</b>');
    assert.equal(
      lines.at(-1),
      'Tx: <a href="https://basescan.org/tx/0xb">exit</a> · <a href="https://basescan.org/tx/0xs">swap</a>',
    );
    assert.equal(c.match(/<a /g)!.length, 2);
    const two = txStepsHtml([['exit', 'u1'], ['swap', 'u2'], ['swap', 'u3']]);
    assert.equal(two, 'Tx: <a href="u1">exit</a> · <a href="u2">swap 1</a> · <a href="u3">swap 2</a>');
    const failed = closeCaption({ rungs: 1, tokenId: '1', txUrls: ['u'], notes: ['Swap ke ETH gagal'] });
    assert.match(failed, /⚠️ Swap ke ETH gagal\nTx: <a href="u">tx<\/a>$/);
  });
  it('close mode shows in the title: close only vs Close & Zap → ETH / stable', () => {
    const only = closeCaption({ rungs: 3, tokenId: '9', txUrls: ['u'], zapTo: null });
    assert.match(only, /^✅ <b>Ladder ditutup<\/b> · 3 rung\n/);
    assert.match(only, /Tx: <a href="u">tx<\/a>$/);
    const eth = closeCaption({ rungs: 3, tokenId: '9', txUrls: ['u'], sold: ['NEWEDEN → ETH'], swapTxs: ['s'], zapTo: 'ETH' });
    assert.match(eth, /^✅ <b>Close &amp; Zap → ETH<\/b> · 3 rung\n/);
    const usdc = closeCaption({ rungs: 1, tokenId: '42', txUrls: ['u'], sold: ['NEWEDEN → ETH', 'ETH → USDC'], swapTxs: ['s1', 's2'], zapTo: 'USDC' });
    assert.match(usdc, /^✅ <b>Close &amp; Zap → USDC<\/b> · #42\n/);
    assert.match(usdc, /Sold      <b>NEWEDEN → ETH, ETH → USDC<\/b>/);
    assert.match(usdc, /Tx: <a href="u">exit<\/a> · <a href="s1">swap 1<\/a> · <a href="s2">swap 2<\/a>$/);
  });
});

it('live card caption: same pro layout as Solana (value, PnL, fees, range)', () => {
  const c = liveCaption({
    name: 'NANA', tag: '🪜×3', protocol: 'v4', chain: 'Robinhood',
    valueUsd: 257.1, pnlUsd: 7.1, pnlPct: 2.84, feesUsd: 1.2, inRange: true,
  });
  assert.equal(
    c,
    '📈 <b>NANA</b> 🪜×3 · V4 · Robinhood\n────────────\nValue     <b>$257.10</b>\nPnL       <b>+$7.10 (+2.84%)</b>\nFees      $1.20\nRange     🟢 in range',
  );
  const loss = liveCaption({ name: 'X', tag: '#1', protocol: 'v3', chain: 'Base', valueUsd: 90, pnlUsd: -10, pnlPct: -10, feesUsd: 0, inRange: false });
  assert.match(loss, /^📉[\s\S]*PnL {7}<b>-\$10\.00 \(-10\.00%\)<\/b>[\s\S]*🔴 out of range$/);
  assert.doesNotMatch(liveCaption({ name: 'Y', tag: '#2', protocol: 'v4', chain: 'BSC', valueUsd: 1, pnlUsd: 0, pnlPct: null, feesUsd: 0, inRange: null }), /Range/);
});

describe('private mode', () => {
  it('live caption: no Value / Fees, PnL shows only the percent', async () => {
    const { liveCaption } = await import('../src/bot/txLinks.js');
    const c = liveCaption({ name: 'NANA', tag: '🪜×3', protocol: 'v4', chain: 'Robinhood', valueUsd: 262.34, pnlUsd: 12.34, pnlPct: 4.94, feesUsd: 3.1, inRange: true, private: true });
    assert.equal(c.includes('$'), false);
    assert.match(c, /PnL {7}<b>\+4\.94%<\/b>/);
    assert.equal(/Value|Fees/.test(c), false);
  });

  it('maskMoney hides every dollar amount and keeps percentages', async () => {
    const { maskMoney } = await import('../src/bot/bot.js');
    assert.equal(maskMoney('Value $1,234.56 · PnL -$4.21 (-1.68%) · fee +$2 · tvl $40.5k'), 'Value ••• · PnL ••• (-1.68%) · fee ••• · tvl •••');
  });
});
