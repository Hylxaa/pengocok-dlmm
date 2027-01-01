import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { txA, txLineHtml, escHtml, closeCaption } from '../src/bot/txLinks.js';
import { formatAggregatedResult } from '../src/chain/aggregate.js';

describe('short tx links (EVM result messages)', () => {
  it('one tx = "Tx: tx", several = "tx 1 · tx 2", none = null', () => {
    assert.equal(txLineHtml(['https://basescan.org/tx/0xa']), 'Tx: <a href="https://basescan.org/tx/0xa">tx</a>');
    assert.equal(
      txLineHtml(['https://x/tx/1', null, 'https://x/tx/2']),
      'Tx: <a href="https://x/tx/1">tx 1</a> · <a href="https://x/tx/2">tx 2</a>',
    );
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
    assert.match(out, /Tx: <a href="https:\/\/basescan\.org\/tx\/0x1">tx<\/a>/);
    assert.match(out, /Dest: <a href="https:\/\/bscscan\.com\/tx\/0x2">tx<\/a>/);
    assert.match(out, /B&lt;NB/);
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
      '✅ <b>Ladder ditutup</b> · 3 rung\n────────────────────\n' +
        'Diterima  <b>238.119499 USDC + 204888.105888 GOOSE</b>\nNilai     <b>$296.76</b>\n' +
        'Tx: <a href="https://basescan.org/tx/0xa">tx</a>',
    );
    assert(!/Cara|Bukti/.test(c));
    const single = closeCaption({ rungs: 1, tokenId: '42', valueUsd: null, txUrls: [] });
    assert.equal(single, '✅ <b>Posisi ditutup</b> · #42\n────────────────────');
  });
});
