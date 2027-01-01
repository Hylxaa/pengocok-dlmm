import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sqrtPriceX96FromMemeQuotePrice } from '../src/chain/v4.js';

const Q96 = 2 ** 96;
const priceOf = (sqrt: bigint, memeIs0: boolean, d0: number, d1: number) => {
  const raw = (Number(sqrt) / Q96) ** 2; // token1 per token0, raw units
  const human = raw * 10 ** (d0 - d1);
  return memeIs0 ? human : 1 / human; // quote per meme
};
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
const MEME = '0xDda61BaC2D5B5BA5c43230213f6360cCF89b2bA3' as const;
const key = (c0: `0x${string}`, c1: `0x${string}`) => ({ currency0: c0, currency1: c1, fee: 10000, tickSpacing: 200, hooks: '0x0000000000000000000000000000000000000000' as const });

describe('create v4 init price', () => {
  for (const p of [1.605e-6, 3.2e-12, 0.0042, 1.5, 2500, 7.7e-9]) {
    it(`USDC(6)=token0, meme(18)=token1 at ${p}`, () => {
      const s = sqrtPriceX96FromMemeQuotePrice({ poolKey: key(USDC, MEME), memeToken: MEME, quotePerMeme: p, decimals0: 6, decimals1: 18 });
      assert.ok(Math.abs(priceOf(s, false, 6, 18) / p - 1) < 1e-6);
    });
    it(`meme(18)=token0, WETH(18)=token1 at ${p}`, () => {
      const s = sqrtPriceX96FromMemeQuotePrice({ poolKey: key(MEME, USDC), memeToken: MEME, quotePerMeme: p, decimals0: 18, decimals1: 18 });
      assert.ok(Math.abs(priceOf(s, true, 18, 18) / p - 1) < 1e-6);
    });
  }
});
