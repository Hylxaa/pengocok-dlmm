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
