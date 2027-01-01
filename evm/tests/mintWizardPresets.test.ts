import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CHAINS,
  MINT_NATIVE_SIZE_PRESETS,
  MINT_STABLE_SIZE_PRESETS,
  MINT_WIDTH_PRESETS,
  RANGE_PRESETS,
} from '../src/config.js';
import { NATIVE_TOKEN } from '../src/chain/tokens.js';
import { isWrappedNative } from '../src/chain/wrap.js';
import { isStableToken } from '../src/chain/swap.js';

describe('mint wizard preset constants', () => {
  it('keeps the /add wizard width presets separate from /settings presets', () => {
    assert.deepEqual(MINT_WIDTH_PRESETS, [30, 50, 80]);
    // /settings presets are untouched by the wizard's request for 30/50/80.
    assert.deepEqual(RANGE_PRESETS, [20, 30, 50]);
  });

  it('offers ETH/WETH-scale amounts for the native deposit branch', () => {
    assert.deepEqual(MINT_NATIVE_SIZE_PRESETS, [0.1, 0.2, 0.25]);
  });

  it('offers USDG-scale amounts for the stable deposit branch', () => {
    assert.deepEqual(MINT_STABLE_SIZE_PRESETS, [100, 300, 500]);
  });
});

describe('deposit token classification (native vs stable) for the size-preset branch', () => {
  const chainId = 4663 as const;

  it('classifies the chain wrapped native as the native branch', () => {
    assert.equal(isWrappedNative(chainId, CHAINS[chainId].wrapped), true);
  });

  it('classifies the v4 native-currency sentinel as native', () => {
    assert.equal(NATIVE_TOKEN.toLowerCase(), '0x0000000000000000000000000000000000000000');
  });

  it('classifies USDG as the stable branch, not native', () => {
    const usdg = CHAINS[chainId].usdg;
    assert.ok(usdg, 'Robinhood chain must define usdg for this test to be meaningful');
    assert.equal(isStableToken(chainId, usdg!), true);
    assert.equal(isWrappedNative(chainId, usdg!), false);
  });
});
