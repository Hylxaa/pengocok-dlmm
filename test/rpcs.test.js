import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-rpcs-"));
process.env.STORE_DIR = dir;
process.env.RPC_URL = "https://fallback.example";

const r = await import("../rpcs.js");
const menu = await import("../bot/rpc-menu.js");
const ok = async () => ({ ok: true, ms: 42, slot: 1 });
const KEY = "0123abcd-4567-89ab-cdef-0123456789ab";
const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" });
const reply = (status = 200) => new Response(JSON.stringify({ jsonrpc: "2.0", id: "1", result: 7 }), { status });

test("falls back to RPC_URL until an RPC is saved", () => {
  assert.deepEqual(r.poolUrls(), ["https://fallback.example"]);
  assert.equal(r.getConnection().rpcEndpoint, "https://fallback.example");
});

test("accepts https URL or bare Helius key, rejects http and junk", () => {
  assert.equal(r.normalizeRpcInput(KEY), `https://mainnet.helius-rpc.com/?api-key=${KEY}`);
  assert.equal(r.normalizeRpcInput("https://rpc.example/abc"), "https://rpc.example/abc");
  assert.throws(() => r.normalizeRpcInput("http://rpc.example"), /https/);
  assert.throws(() => r.normalizeRpcInput("hello"), /Format/);
});

test("mask never shows the key", () => {
  const m = r.maskRpc(`https://mainnet.helius-rpc.com/?api-key=${KEY}`);
  assert.equal(m, "mainnet.helius-rpc.com/•••");
  assert.ok(!m.includes("0123"));
});

test("a failing RPC is not saved", async () => {
  await assert.rejects(r.addRpc("https://dead.example", async () => ({ ok: false, error: "timeout" })), /timeout/);
  assert.equal(r.listRpcs().rpcs.length, 0);
});

test("pool holds max 10 RPCs, duplicates ignored, file is private", async () => {
  for (let i = 1; i <= 10; i++) await r.addRpc(`https://n${i}.example/k${i}`, ok);
  assert.equal(r.poolUrls().length, 10);
  await assert.rejects(r.addRpc("https://eleven.example/k", ok), /Maksimal 10/);
  assert.equal((await r.addRpc("https://n1.example/k1", ok)).existed, true);
  assert.equal(fs.statSync(path.join(dir, "rpcs.json")).mode & 0o777, 0o600);
  assert.ok(!menu.rpcButtons().flat().some((b) => b.callback_data === "rpc:add"), "Add hidden at 10/10");
});

test("every request rotates round-robin so all RPCs are used evenly", async () => {
  const hits = new Map();
  const f = r.makeRotatingFetch(async (url) => { hits.set(url, (hits.get(url) ?? 0) + 1); return reply(); });
  for (let i = 0; i < 50; i++) await f("ignored", { method: "POST", body });
  assert.equal(hits.size, 10, "all 10 RPCs used");
  assert.deepEqual([...new Set(hits.values())], [5], "50 requests = 5 per RPC");
});

test("429/5xx/network errors fail over to the next RPC and put the bad one on cooldown", async () => {
  const urls = r.poolUrls();
  const bad = new Set([urls[0], urls[1], urls[2]]);
  const calls = [];
  const f = r.makeRotatingFetch(async (url) => {
    calls.push(url);
    if (url === urls[0]) return reply(429);
    if (url === urls[1]) return reply(503);
    if (url === urls[2]) throw new TypeError("fetch failed");
    return reply();
  });
  for (let i = 0; i < 30; i++) assert.equal((await f("x", { method: "POST", body })).status, 200);
  for (const u of bad) {
    assert.equal(calls.filter((c) => c === u).length, 1, "a failing RPC is tried once, then skipped while cooling");
    assert.ok(r.rpcStats(u).cooldownUntil > Date.now());
  }
  assert.ok(menu.rpcText().includes("⏸️"), "card shows cooldown");
});

test("when every RPC fails the last error surfaces instead of hanging", async () => {
  const f = r.makeRotatingFetch(async () => reply(429));
  assert.equal((await f("x", { method: "POST", body })).status, 429);
});

test("Connection sends real web3 calls through the rotation", async () => {
  const seen = new Set();
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => { seen.add(String(url)); return reply(); };
  try {
    // fresh pool after removal so cached Connection is rebuilt with the patched fetch
    const { rpcs } = r.listRpcs();
    r.removeRpc(rpcs[9].id);
    for (const u of r.poolUrls()) r.markHealthy(u); // previous test put every RPC on cooldown
    const conn = r.getConnection();
    for (let i = 0; i < 20; i++) assert.equal(await conn.getSlot(), 7);
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(seen.size >= 6, `slots spread across RPCs (saw ${[...seen].join(",")})`);
});

test("remove by stable id; card hides keys; buttons fit Telegram limits", () => {
  assert.equal(r.removeRpc("nope"), false);
  const text = menu.rpcText();
  assert.match(text, /^🌐 <b>RPC<\/b> · 9\/10 saved · 🔄 rolling/);
  assert.ok(!/k\d/.test(text.replace(/ok\/\d+ fail/g, "")) && text.includes("n1.example/•••"));
  assert.ok(!text.includes("(active)") && !text.includes("Pakai"));
  for (const b of menu.rpcButtons().flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
});

test("Helius keys are taken from helius-rpc.com RPCs in the pool, rotated, deduped", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-hk-"));
  const prev = process.env.STORE_DIR;
  process.env.STORE_DIR = d;
  try {
    await r.addRpc("11111111-1111-1111-1111-111111111111", ok);
    await r.addRpc("https://mainnet.helius-rpc.com/?api-key=22222222-2222-2222-2222-222222222222", ok);
    await r.addRpc("https://other.example/?api-key=notHelius", ok);
    const first = r.heliusKeys();
    const second = r.heliusKeys();
    assert.equal(first.length, 2);
    assert.ok(!first.includes("notHelius"));
    assert.notEqual(first[0], second[0], "start key rotates between calls");
  } finally {
    process.env.STORE_DIR = prev;
  }
});

test("pinned fetch keeps one RPC for a whole operation and fails over only on error", async () => {
  assert.ok(r.poolUrls().length >= 2);
  const hits = [];
  let fail = null;
  const fake = async (url) => { hits.push(url); return new Response("{}", { status: url === fail ? 429 : 200 }); };
  const pinned = r.makePinnedFetch(fake);
  for (let i = 0; i < 5; i++) await pinned(null, {});
  assert.equal(new Set(hits).size, 1, "same RPC for every call");
  fail = hits[0];
  hits.length = 0;
  await pinned(null, {});
  await pinned(null, {});
  assert.equal(hits[0], fail);
  assert.notEqual(hits[1], fail, "moved to another RPC after 429");
  assert.equal(hits[2], hits[1], "and sticks to it");
});

test("pinned connection: websocket endpoint = the pinned HTTP RPC", () => {
  const c = r.getPinnedConnection();
  assert.ok(r.poolUrls().includes(c.rpcEndpoint));
});

test("read-your-writes: after a confirmed tx every read/simulate/send carries the slot floor", () => {
  assert.equal(r.withMinContextSlot({ method: "getBalance", params: ["W"] }, 0).params.length, 1, "no floor = untouched");
  assert.deepEqual(r.withMinContextSlot({ method: "getBalance", params: ["W", { commitment: "confirmed" }] }, 100).params[1], { commitment: "confirmed", minContextSlot: 100 });
  assert.deepEqual(r.withMinContextSlot({ method: "getBalance", params: ["W"] }, 100).params[1], { minContextSlot: 100 });
  assert.deepEqual(r.withMinContextSlot({ method: "getTokenAccountsByOwner", params: ["W", { mint: "M" }, { encoding: "base64" }] }, 7).params[2], { encoding: "base64", minContextSlot: 7 });
  assert.deepEqual(r.withMinContextSlot({ method: "simulateTransaction", params: ["TX", { encoding: "base64" }] }, 9).params[1], { encoding: "base64", minContextSlot: 9 });
  assert.deepEqual(r.withMinContextSlot({ method: "getLatestBlockhash", params: [] }, 5).params[0], { minContextSlot: 5 });
  assert.equal(r.withMinContextSlot({ method: "getBalance", params: ["W", { minContextSlot: 500 }] }, 100).params[1].minContextSlot, 500, "never lowers");
  const st = { method: "getSignatureStatuses", params: [["S"]] };
  assert.equal(r.withMinContextSlot(st, 100), st, "methods without minContextSlot untouched");
});

test("read-your-writes: a node behind the floor (-32016) is asked again until it caught up", async () => {
  const state = { floor: 0 };
  const seen = [];
  let behind = 2;
  const inner = async (_u, init) => {
    seen.push(JSON.parse(init.body));
    if (JSON.parse(init.body).params?.[1]?.minContextSlot && behind-- > 0) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32016, message: "Minimum context slot has not been reached" } }));
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 200 }, value: 4_990_000_000 } }));
  };
  const f = r.makeFloorFetch(inner, state, { delayMs: 1 });
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: ["W", { commitment: "confirmed" }] });
  await f("x", { method: "POST", body });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].params[1].minContextSlot, undefined, "no confirmed tx yet = no floor");
  state.floor = 150; // a withdraw confirmed at slot 150
  seen.length = 0;
  const res = await (await f("x", { method: "POST", body })).json();
  assert.equal(seen.length, 3, "two stale nodes, third one has the slot");
  assert.ok(seen.every((b) => b.params[1].minContextSlot === 150));
  assert.equal(res.result.value, 4_990_000_000, "the fresh balance, not the stale one");
});

test("pinned connection raises the floor from each confirmed tx and sends it on the next read", async () => {
  const bodies = [];
  const fake = async (_u, init) => {
    const b = JSON.parse(init.body);
    bodies.push(b);
    if (b.method === "getSignatureStatuses") return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { context: { slot: 4242 }, value: [{ slot: 4240, confirmations: 1, err: null, confirmationStatus: "confirmed" }] } }));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { context: { slot: 4300 }, value: 1 } }));
  };
  const c = r.getPinnedConnection({ baseFetch: fake });
  assert.equal(c.minContextSlot(), 0);
  c.raiseMinContextSlot(4242);
  await c.getBalance(new (await import("@solana/web3.js")).PublicKey("So11111111111111111111111111111111111111112"));
  const bal = bodies.find((b) => b.method === "getBalance");
  assert.equal(bal.params[1].minContextSlot, 4242);
  c.raiseMinContextSlot(100);
  assert.equal(c.minContextSlot(), 4242, "floor never goes down");
});

test("blockhash read raises the slot floor, so the send goes to a node that knows it", async () => {
  const state = { floor: 0 };
  const seen = [];
  let behind = 1;
  const inner = async (_u, init) => {
    const b = JSON.parse(init.body);
    seen.push(b);
    if (b.method === "getLatestBlockhash") return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { context: { slot: 900 }, value: { blockhash: "BH", lastValidBlockHeight: 1 } } }));
    if (b.params?.[1]?.minContextSlot && behind-- > 0) return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, error: { code: -32016, message: "Minimum context slot has not been reached" } }));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: "SIG" }));
  };
  const f = r.makeFloorFetch(inner, state, { delayMs: 1 });
  const bh = await (await f("x", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] }) })).json();
  assert.equal(bh.result.value.blockhash, "BH", "response still readable after peeking");
  assert.equal(state.floor, 900);
  const sent = await (await f("x", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "sendTransaction", params: ["TX", { encoding: "base64" }] }) })).json();
  assert.equal(sent.result, "SIG");
  const sends = seen.filter((b) => b.method === "sendTransaction");
  assert.equal(sends.length, 2, "lagging node asked again");
  assert.ok(sends.every((b) => b.params[1].minContextSlot === 900));
});
