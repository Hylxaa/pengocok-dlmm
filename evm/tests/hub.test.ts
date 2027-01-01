import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { prefixCallback, prefixMarkup, unprefixUpdate } from '../src/hub.js';
import { detectChains, rankChains } from '../src/chain/detect.js';

describe('hub prefix', () => {
  it('prefixes EVM buttons, keeps hub buttons', () => {
    assert.equal(prefixCallback('set:chain:56'), 'e:set:chain:56');
    assert.equal(prefixCallback('hub:menu'), 'hub:menu');
    assert.equal(prefixCallback('e:x'), 'e:x');
    assert.throws(() => prefixCallback('x'.repeat(63)));
  });
  it('rewrites inline keyboards, drops reply keyboards', () => {
    const m = prefixMarkup({ inline_keyboard: [[{ text: 'a', callback_data: 'pos:v4:uni:1' }, { text: 'u', url: 'https://x' }]] }) as {
      inline_keyboard: { callback_data?: string }[][];
    };
    assert.equal(m.inline_keyboard[0]![0]!.callback_data, 'e:pos:v4:uni:1');
    assert.equal(m.inline_keyboard[0]![1]!.callback_data, undefined);
    assert.equal(prefixMarkup({ keyboard: [[{ text: '📊 Positions' }]] }), undefined);
  });
  it('strips the prefix on the way in', () => {
    const u = unprefixUpdate({ update_id: 1, callback_query: { id: 'q', data: 'e:evm:menu' } } as never);
    assert.equal(u.callback_query!.data, 'evm:menu');
  });
});

describe('chain detect', () => {
  const ds = (body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body))) as typeof fetch;
  it('ranks chains by liquidity', () => {
    const hits = rankChains([
      { chainId: 'base', liquidityUsd: 0, liquidity: { usd: 100 } },
      { chainId: 'robinhood', liquidity: { usd: 900 } },
      { chainId: 'base', liquidity: { usd: 50 } },
      { chainId: 'solana', liquidity: { usd: 5000 } },
    ] as never);
    assert.deepEqual(hits.map((h) => h.chainId), [4663, 8453]);
    assert.equal(hits[1]!.liquidityUsd, 150);
  });
  it('token CA via DexScreener', async () => {
    const hits = await detectChains('0x0bd7d308f8e1639fab988df18a8011f41eacad73', {
      fetchImpl: ds({ pairs: [{ chainId: 'robinhood', liquidity: { usd: 10 } }] }),
    });
    assert.deepEqual(hits.map((h) => h.chainId), [4663]);
  });
  it('falls back to on-chain probes when DexScreener has nothing', async () => {
    const hits = await detectChains('0x'.padEnd(42, 'a'), {
      fetchImpl: ds({ pairs: null }),
      probeCode: async (id) => id === 8453,
    });
    assert.deepEqual(hits.map((h) => h.chainId), [8453]);
    let called = 0;
    const pool = await detectChains('0x'.padEnd(66, 'b'), {
      fetchImpl: (async () => { called++; return new Response('{}'); }) as typeof fetch,
      probeV4Pool: async (id) => id === 56,
    });
    assert.deepEqual(pool.map((h) => h.chainId), [56]);
    assert.equal(called, 0, '64-hex never leaves for DexScreener');
  });
  it('ignores non-hex text', async () => {
    assert.deepEqual(await detectChains('hello'), []);
  });
});

import { activityDot, formatAgo, formatFeeLabel, poolButtonLabel } from '../src/bot/poolPicker.js';
import { formatRangeStatus, formatSideBar } from '../src/chain/rangeGauge.js';
import { parsePresetInput } from '../src/db/index.js';

describe('pool list labels', () => {
  it('dot by last swap, hook and dynamic fee', () => {
    assert.equal(activityDot(5), '🟢');
    assert.equal(activityDot(600), '🟡');
    assert.equal(activityDot(90_000), '🟠');
    assert.equal(activityDot(null), '⚪');
    assert.equal(formatAgo(58 * 60), '58m');
    assert.equal(formatAgo(4.1 * 86400), '4.1h');
    assert.equal(formatFeeLabel(0x800000), 'dynamic');
    assert.equal(formatFeeLabel(10000), '1.00%');
    const label = poolButtonLabel({
      protocol: 'v4', otherSymbol: 'wTAO', tvlUsd: 61_300, fee: 0x800000, lastSwapAt: 1000,
      poolKey: { hooks: '0x00000000000000000000000000000000000000aa' },
    } as never, 1001);
    assert.equal(label, '🟢 1s wTAO · $61.3k · dynamic · v4 🪝');
  });
});

describe('position card bar', () => {
  it('pins the dot and says how far out of range', () => {
    assert.equal(formatSideBar({ low: 23.5, high: 90.7, current: 112.6, width: 5 }), '−100% ━━━━● 0%');
    assert.equal(formatSideBar({ low: 1, high: 2, current: 3 }), '−100% ━━━━━━━━━● 0%');
    assert.equal(formatRangeStatus({ low: 23.5222, high: 90.7288, current: 112.57 }), '🔴 Out-of-range · 24.1% above the range');
    assert.equal(formatRangeStatus({ low: 1, high: 2, current: 1.5 }), '🟢 In-range');
  });
});

describe('preset input', () => {
  it('parses like the DLMM bot', () => {
    assert.deepEqual(parsePresetInput('-30% -50% -80%', 99), [30, 50, 80]);
    assert.deepEqual(parsePresetInput('0,1 0.2 0.5', 1e9), [0.1, 0.2, 0.5]);
    assert.equal(parsePresetInput('1 2 3 4 5', 99), null);
    assert.equal(parsePresetInput('150', 99), null);
  });
});
