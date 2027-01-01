import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  availableV3Dexes,
  dexCode,
  feeTiersForDex,
  parseDexCode,
  resolveV3Contracts,
} from '../src/config.js';

describe('PancakeSwap V3 BSC config', () => {
  it('exposes Uniswap and PancakeSwap only on BSC', () => {
    assert.deepEqual(availableV3Dexes(56), ['uniswap', 'pancakeswap']);
    assert.deepEqual(availableV3Dexes(4663), ['uniswap']);
    assert.deepEqual(availableV3Dexes(8453), ['uniswap']);
  });

  it('resolves the official PancakeSwap V3 BSC contracts', () => {
    assert.deepEqual(resolveV3Contracts(56, 'pancakeswap'), {
      factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
      npm: '0x46A15B0b27311cedF172AB29E4f4766fbE7F4364',
      swapRouter: '0x1b81D678ffb9C0263b24A97847620C99d213eB14',
    });
    assert.throws(() => resolveV3Contracts(4663, 'pancakeswap'), /not deployed/i);
  });

  it('keeps callback codes and legacy defaults stable', () => {
    assert.equal(dexCode('pancakeswap'), 'pcs');
    assert.equal(parseDexCode('pcs'), 'pancakeswap');
    assert.equal(parseDexCode(undefined), 'uniswap');
  });

  it('uses PancakeSwap fee tier 2500 instead of Uniswap tier 3000', () => {
    assert.deepEqual(feeTiersForDex('pancakeswap'), [100, 500, 2500, 10000]);
    assert.deepEqual(feeTiersForDex('uniswap'), [100, 500, 3000, 10000]);
  });
});
