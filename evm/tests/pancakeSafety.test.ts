import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_STABLE_SWAP_SLIPPAGE_BPS,
  DEFAULT_SWAP_SLIPPAGE_BPS,
  protectedMinOut,
} from '../src/chain/swap.js';

describe('Pancake/Uniswap shared swap protection', () => {
  it('uses 3 percent as the default slippage ceiling', () => {
    assert.equal(DEFAULT_SWAP_SLIPPAGE_BPS, 300);
    assert.equal(DEFAULT_STABLE_SWAP_SLIPPAGE_BPS, 300);
  });

  it('computes one protected minimum output', () => {
    assert.equal(protectedMinOut(10_000n, 300), 9_700n);
  });

  it('refuses zero output estimates', () => {
    assert.throws(() => protectedMinOut(0n, 300), /estimate.*0/i);
  });
});
