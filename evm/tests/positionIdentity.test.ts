import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { positionIdentityKey } from '../src/db/index.js';

describe('positionIdentityKey', () => {
  it('separates identical NFT numbers across venues and protocols', () => {
    const uniV3 = positionIdentityKey({ chainId: 56, tokenId: '42', protocol: 'v3', dex: 'uniswap' });
    const pcsV3 = positionIdentityKey({ chainId: 56, tokenId: '42', protocol: 'v3', dex: 'pancakeswap' });
    const uniV4 = positionIdentityKey({ chainId: 56, tokenId: '42', protocol: 'v4', dex: 'uniswap' });
    assert.equal(new Set([uniV3, pcsV3, uniV4]).size, 3);
  });

  it('defaults legacy rows to Uniswap v3', () => {
    assert.equal(
      positionIdentityKey({ chainId: 56, tokenId: '42' }),
      positionIdentityKey({ chainId: 56, tokenId: '42', protocol: 'v3', dex: 'uniswap' }),
    );
  });
});
