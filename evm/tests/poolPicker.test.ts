import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { poolPickerKeyboard } from '../src/bot/poolPicker.js';
import type { ListedPool } from '../src/chain/pools.js';

const pool = (over: Partial<ListedPool>): ListedPool =>
  ({
    protocol: 'v3',
    dex: 'uniswap',
    poolAddress: '0x0000000000000000000000000000000000000001',
    label: 'MEME/USDG 1%',
    otherSymbol: 'MEME',
    fee: 10_000,
    tvlUsd: 12_345,
    ...over,
  }) as ListedPool;

function callbacks(kb: ReturnType<typeof poolPickerKeyboard>): string[] {
  return kb.inline_keyboard.flat().map((b) => ('callback_data' in b ? b.callback_data : ''));
}

describe('poolPickerKeyboard', () => {
  it('maps each pool to its index callback so a rebuilt list stays tappable', () => {
    const kb = poolPickerKeyboard([pool({}), pool({ otherSymbol: 'WETH' })]);

    const cbs = callbacks(kb);
    assert.equal(cbs[0], 'pool:0');
    assert.equal(cbs[1], 'pool:1');
  });

  it('keeps the create-v4 escape hatch as the last action', () => {
    const kb = poolPickerKeyboard([pool({})]);

    assert.equal(callbacks(kb).at(-1), 'createv4:preview');
  });

  it('still offers create-v4 when the pool list is empty', () => {
    assert.deepEqual(callbacks(poolPickerKeyboard([])), ['createv4:preview']);
  });
});
