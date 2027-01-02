import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { capSlippageBps, isPreSendRevert, kyberSlug, MAX_ZAP_SLIPPAGE_BPS, waitAllowance } from '../src/chain/kyber.js';
import { POLL_MS } from '../src/chain/clients.js';
import { zapTargetStable } from '../src/chain/swap.js';
import { CHAINS } from '../src/config.js';

describe('close zapout: KyberSwap route, 3% cap, pair stable', () => {
  it('slippage is never above 3%', () => {
    assert.equal(MAX_ZAP_SLIPPAGE_BPS, 300);
    assert.equal(capSlippageBps(800), 300);
    assert.equal(capSlippageBps(1500), 300);
    assert.equal(capSlippageBps(Number.NaN), 300);
    assert.equal(capSlippageBps(50), 50);
    assert.equal(capSlippageBps(0), 10);
  });

  it('every supported chain has a Kyber slug', () => {
    assert.equal(kyberSlug(1), 'ethereum');
    assert.equal(kyberSlug(56), 'bsc');
    assert.equal(kyberSlug(8453), 'base');
    assert.equal(kyberSlug(4663), 'robinhood');
  });

  it('close → stable ends in the stable the pair holds, never a mix', () => {
    const meme = '0x1111111111111111111111111111111111111111';
    // Ethereum has USDT (primary) and USDC: a USDC pool stays USDC, a USDT pool stays USDT
    assert.equal(zapTargetStable(1, [meme, CHAINS[1].usdc!]), CHAINS[1].usdc);
    assert.equal(zapTargetStable(1, [CHAINS[1].usdt!, meme]), CHAINS[1].usdt);
    // BSC USDC pool → USDC (not the chain primary USDT)
    assert.equal(zapTargetStable(56, [meme, CHAINS[56].usdc!.toLowerCase()]), CHAINS[56].usdc);
    // no stable in the pair (meme/WETH) → chain primary stable
    assert.equal(zapTargetStable(8453, [meme, CHAINS[8453].wrapped]), CHAINS[8453].usdc);
    assert.equal(zapTargetStable(56, [meme, CHAINS[56].wrapped]), CHAINS[56].usdt);
  });

  it('the zap sends no route through the old 8% stable swap anymore', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../src/chain/swap.ts', import.meta.url), 'utf8');
    const zap = src.slice(src.indexOf('export async function swapAfterClose'), src.indexOf('export function zapTargetStable'));
    assert.doesNotMatch(zap, /, 800\)/);
    assert.match(zap, /kyberSwap\(chainId, addr, out, use, MAX_ZAP_SLIPPAGE_BPS\)/);
  });

  it('waits for the approval to be visible before swapping', async () => {
    let n = 0;
    const seen = await waitAllowance(async () => (++n >= 3 ? 10n : 0n), 10n, 5, 1);
    assert.equal(seen, true);
    assert.equal(n, 3);
    assert.equal(await waitAllowance(async () => 0n, 10n, 3, 1), false);
  });

  it('only a pre-send revert (lagging RPC) gets the one retry', () => {
    assert.equal(isPreSendRevert(new Error('Execution reverted with reason: Call failed.')), true);
    assert.equal(isPreSendRevert(new Error('KyberSwap swap reverted: https://x/tx/0x1')), false);
    assert.equal(isPreSendRevert(new Error('KyberSwap 400: no route')), false);
  });

  it('receipts are polled fast, not the 4 s viem default', () => {
    assert.ok(POLL_MS[4663] <= 250);
    assert.ok(POLL_MS[8453] <= 500 && POLL_MS[56] <= 500);
  });

  it('route request and approval run in parallel', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../src/chain/kyber.ts', import.meta.url), 'utf8');
    assert.match(src, /Promise\.allSettled\(\[\s*kyberRoute\(/);
    assert.match(src, /approve\(KYBER_ROUTER\)/);
  });
});
