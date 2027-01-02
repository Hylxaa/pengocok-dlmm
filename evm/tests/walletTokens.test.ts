import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evmTokensText, pickEvmTokens, MIN_TOKEN_USD } from '../src/bot/walletTokens.js';

const row = (address: string, usd: number, raw = 1n, symbol = 'T') =>
  ({ address: address as `0x${string}`, symbol, decimals: 18, raw, amount: 1, usd });

describe('EVM wallet tokens', () => {
  it('keeps >= $0.3, skips core and empty, biggest first', () => {
    assert.equal(MIN_TOKEN_USD, 0.3);
    const core = new Set(['0x00000000000000000000000000000000000000aa']);
    const got = pickEvmTokens(
      [
        row('0x0000000000000000000000000000000000000001', 0.29, 1n, 'DUST'),
        row('0x0000000000000000000000000000000000000002', 0.3, 1n, 'EDGE'),
        row('0x0000000000000000000000000000000000000003', 40, 1n, 'BIG'),
        row('0x00000000000000000000000000000000000000AA', 90, 1n, 'WETH'),
        row('0x0000000000000000000000000000000000000004', 90, 0n, 'EMPTY'),
        row('0x0000000000000000000000000000000000000005', NaN, 1n, 'NOPRICE'),
      ],
      core,
    );
    assert.deepEqual(got.map((t) => t.symbol), ['BIG', 'EDGE']);
  });

  it('screen shows chain, rows, total; empty state', () => {
    const html = evmTokensText('Robinhood', [row('0x0000000000000000000000000000000000000003', 12.34, 1n, 'NANA')]);
    assert.match(html, /🪙 <b>Wallet Tokens<\/b> · Robinhood · min \$0\.30/);
    assert.match(html, /1\. <b>NANA<\/b>  1\.00  \$12\.34/);
    assert.match(html, /Total     <b>\$12\.34<\/b>/);
    assert.match(evmTokensText('Base', []), /✨ Wallet clean · no tokens above \$0\.30/);
  });
});
