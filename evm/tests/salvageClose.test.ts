import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeAbiParameters, type Address } from 'viem';
import { encodeNormalClose, encodeSalvageClose, isGoodLeg } from '../src/chain/salvageClose.js';

const DUCAT = '0xd0ca71118ca21d674f9018a53026a38a0ab54dbf' as Address;
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168' as Address;
const W = '0x0000000000000000000000000000000000000001' as Address;
const unpack = (h: `0x${string}`) => decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], h);

describe('smart close (trap token salvage)', () => {
  it('salvage = BURN per rung + CLEAR_OR_TAKE(trap, max) + TAKE(good, open delta)', () => {
    const [actions, params] = unpack(encodeSalvageClose([1n, 2n, 3n], DUCAT, USDG, W));
    assert.equal(actions, '0x0303031' + '30e');
    assert.equal(params.length, 5);
    const [clr, max] = decodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], params[3]!);
    assert.equal(clr.toLowerCase(), DUCAT);
    assert.equal(max, (1n << 256n) - 1n);
    const [take, to, amt] = decodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], params[4]!);
    assert.equal(take, USDG);
    assert.equal(to, W);
    assert.equal(amt, 0n);
  });
  it('normal close keeps both legs (TAKE_PAIR)', () => {
    const [actions] = unpack(encodeNormalClose([7n], USDG, DUCAT, W));
    assert.equal(actions, '0x0311');
  });
  it('ETH / WETH / stables are the leg worth keeping, meme is not', () => {
    assert.ok(isGoodLeg(4663, USDG));
    assert.ok(isGoodLeg(4663, '0x0000000000000000000000000000000000000000'));
    assert.ok(isGoodLeg(4663, '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'));
    assert.equal(isGoodLeg(4663, DUCAT), false);
  });
});
