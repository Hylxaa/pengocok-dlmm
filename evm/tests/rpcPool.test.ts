import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

process.env.EVM_RPCS_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-')), 'rpcs.json');
process.env.RPC_8453 = 'https://base-mainnet.g.alchemy.com/v2/keyA';
process.env.RPC_8453_2 = 'https://base-mainnet.g.alchemy.com/v2/keyB';
process.env.RPC_8453_3 = 'https://mainnet.base.org';
const pool = await import('../src/chain/rpcPool.js');

type Reply = { status?: number; body?: unknown; throws?: boolean };
const fakeFetch = (by: Record<string, Reply | ((body: any) => Reply)>, seen: string[]) =>
  (async (url: string, init: RequestInit) => {
    seen.push(String(url));
    const r0 = by[String(url)] ?? { status: 200, body: { jsonrpc: '2.0', id: 1, result: '0x1' } };
    const r = typeof r0 === 'function' ? r0(JSON.parse(String(init.body))) : r0;
    if (r.throws) throw new Error('ECONNRESET');
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;

describe('EVM rpc pool', () => {
  it('private RPCs rotate, public ones are backup only', () => {
    assert.deepEqual(pool.rotationUrls(8453), [process.env.RPC_8453, process.env.RPC_8453_2]);
    assert.equal(pool.backupUrls(8453)[0], 'https://mainnet.base.org');
    assert.ok(pool.backupUrls(8453).includes('https://base-rpc.publicnode.com'));
  });

  it('round-robin across the rotation', () => {
    const a = pool.nextOrder(8453)[0];
    const b = pool.nextOrder(8453)[0];
    assert.notEqual(a, b);
  });

  it('a 429 key is skipped and cooled, the request moves on', async () => {
    const seen: string[] = [];
    const req = pool.makePoolRequest(8453, fakeFetch({ [process.env.RPC_8453!]: { status: 429 }, [process.env.RPC_8453_2!]: { status: 429 } }, seen));
    const r = await req({ method: 'eth_blockNumber' });
    assert.equal(r, '0x1');
    // both Alchemy keys limited → answered by a public backup
    assert.ok(pool.backupUrls(8453).includes(seen.at(-1)!));
    assert.ok(pool.rpcStats(process.env.RPC_8453!).cooldownUntil > Date.now());
  });

  it('Alchemy capacity error in the JSON body also fails over', async () => {
    const seen: string[] = [];
    pool.markHealthy(process.env.RPC_8453!);
    pool.markHealthy(process.env.RPC_8453_2!);
    const cap = { body: { jsonrpc: '2.0', id: 1, error: { code: 429, message: 'Monthly capacity limit exceeded' } } };
    const req = pool.makePoolRequest(8453, fakeFetch({ [process.env.RPC_8453!]: cap, [process.env.RPC_8453_2!]: cap }, seen));
    assert.equal(await req({ method: 'eth_chainId' }), '0x1');
  });

  it('a revert is a real answer: thrown, not retried on other RPCs', async () => {
    const seen: string[] = [];
    pool.markHealthy(process.env.RPC_8453!);
    pool.markHealthy(process.env.RPC_8453_2!);
    const rev = { body: { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted: STF', data: '0x08c379a0' } } };
    const req = pool.makePoolRequest(8453, fakeFetch({ [process.env.RPC_8453!]: rev, [process.env.RPC_8453_2!]: rev }, seen));
    await assert.rejects(req({ method: 'eth_call', params: [] }), /reverted/);
    assert.equal(seen.length, 1);
  });

  it('send that timed out then "already known" on the next RPC returns the tx hash', async () => {
    const seen: string[] = [];
    pool.markHealthy(process.env.RPC_8453!);
    pool.markHealthy(process.env.RPC_8453_2!);
    const raw = '0x02f86c0182';
    const order = pool.nextOrder(8453);
    const req = pool.makePoolRequest(8453, fakeFetch({
      [order[1]!]: { throws: true },
      [order[2]!]: { body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'already known' } } },
    }, seen));
    // first try goes to order[0] of the NEXT call; make every rotation url drop the send
    const req2 = pool.makePoolRequest(8453, fakeFetch(Object.fromEntries(
      [...pool.rotationUrls(8453), ...pool.backupUrls(8453)].map((u, i) => [u, i === 0 ? { throws: true } : { body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'already known' } } }]),
    ), seen));
    void req;
    const h = await req2({ method: 'eth_sendRawTransaction', params: [raw] }).catch((e) => e);
    assert.match(String(h), /^0x[0-9a-f]{64}$/);
  });

  it('64-hex (possible private key) is refused as RPC input', async () => {
    assert.equal(pool.looksLikeRpcInput('0x' + 'ab'.repeat(32)), false);
    await assert.rejects(pool.addRpcInput('ab'.repeat(32)), /private key/);
  });

  it('bare Alchemy key is probed on every chain, only answering chains are saved', async () => {
    const key = 'Abcdefghijklmnopqrstu1';
    const ok = (id: number) => (b: any) => ({ body: { jsonrpc: '2.0', id: b.id, result: b.method === 'eth_chainId' ? '0x' + id.toString(16) : '0x10' } });
    const f = fakeFetch({
      [`https://base-mainnet.g.alchemy.com/v2/${key}`]: ok(8453),
      [`https://eth-mainnet.g.alchemy.com/v2/${key}`]: ok(1),
      [`https://robinhood-mainnet.g.alchemy.com/v2/${key}`]: { status: 403 },
      [`https://bnb-mainnet.g.alchemy.com/v2/${key}`]: { status: 403 },
    }, []);
    const res = await pool.addRpcInput(key, f);
    assert.deepEqual(res.filter((r) => r.status === 'added').map((r) => r.chainId).sort(), [1, 8453]);
    assert.equal(pool.listSaved(8453).length, 1);
    assert.equal(pool.rotationUrls(8453)[0], `https://base-mainnet.g.alchemy.com/v2/${key}`);
    assert.equal(fs.statSync(process.env.EVM_RPCS_PATH!).mode & 0o777, 0o600);
  });

  it('masks keys', () => {
    assert.equal(pool.maskRpc('https://base-mainnet.g.alchemy.com/v2/secret'), 'base-mainnet.g.alchemy.com/•••');
  });
});

describe('EVM rpc delete', () => {
  it('deleting an .env Alchemy key hides it on every chain without touching .env', async () => {
    const keyA = pool.alchemyKeyOf(process.env.RPC_8453!)!;
    assert.ok(pool.rotationUrls(8453).includes(process.env.RPC_8453!));
    const n = pool.removeAlchemyKey(pool.urlId(keyA));
    assert.ok(n >= 1);
    assert.ok(!pool.rotationUrls(8453).includes(process.env.RPC_8453!));
    assert.equal(process.env.RPC_8453, 'https://base-mainnet.g.alchemy.com/v2/keyA');
    // the other key and the public backup are still there
    assert.ok(pool.rotationUrls(8453).includes(process.env.RPC_8453_2!));
    assert.ok(pool.backupUrls(8453).length > 0);
  });

  it('a saved RPC is removed per chain', () => {
    const saved = pool.listSaved(1)[0]!;
    assert.ok(pool.removeUrl(1, pool.urlId(saved.url)));
    assert.equal(pool.listSaved(1).length, 0);
  });

  it('labels show only the last 4 of an Alchemy key', () => {
    assert.equal(pool.rpcLabel('https://eth-mainnet.g.alchemy.com/v2/Abcdefghijklmnopqrstu1'), 'Alchemy ••••stu1');
  });
});
