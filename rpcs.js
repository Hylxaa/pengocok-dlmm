// RPC pool for the Telegram bot (max 10). All saved RPCs are used in rotation:
// every JSON-RPC request goes to the next RPC (round-robin). An RPC that answers
// 429/5xx or cannot be reached is skipped for a short cooldown and the same request
// is retried on the next one, so one dead/limited RPC never stalls the bot.
// Stored in STORE_DIR/rpcs.json (mode 0600). With no saved RPC, RPC_URL from env is used.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Connection } from "@solana/web3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = () => path.join(process.env.STORE_DIR || __dirname, "rpcs.json");
export const MAX_RPCS = 10;
export const COOLDOWN_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let cursor = 0;
const stats = new Map(); // url -> { ok, fail, cooldownUntil, lastMs, lastError }
let cached = { key: null, conn: null };

function read() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE(), "utf8"));
    const rpcs = Array.isArray(d.rpcs) ? d.rpcs.filter((r) => typeof r?.url === "string" && typeof r?.id === "string") : [];
    return { rpcs };
  } catch {
    return { rpcs: [] };
  }
}

function write(d) {
  const tmp = `${FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ rpcs: d.rpcs }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

/** Accepts a full https RPC URL or a bare Helius API key (UUID). */
export function normalizeRpcInput(input) {
  const t = String(input).trim();
  if (UUID.test(t)) return `https://mainnet.helius-rpc.com/?api-key=${t.toLowerCase()}`;
  let u;
  try { u = new URL(t); } catch { throw new Error("Format tidak valid. Kirim URL RPC (https://...) atau API key Helius."); }
  if (u.protocol !== "https:") throw new Error("RPC harus pakai https://");
  if (u.username || u.password) throw new Error("URL dengan user:password tidak didukung.");
  return u.href;
}

/** Display form that never shows the API key. */
export function maskRpc(url) {
  try {
    const u = new URL(url);
    const hasSecret = u.search.length > 1 || u.pathname.length > 1;
    return `${u.host}${hasSecret ? "/•••" : ""}`;
  } catch {
    return "invalid";
  }
}

/** True when a free-text message looks like an RPC URL or Helius key. */
export function looksLikeRpcInput(text) {
  const t = String(text).trim();
  return UUID.test(t) || /^https:\/\/\S+/i.test(t);
}

/** URLs in the pool: saved RPCs, or the env RPC_URL when none are saved. */
export function poolUrls() {
  const { rpcs } = read();
  if (rpcs.length) return rpcs.map((r) => r.url);
  return process.env.RPC_URL ? [process.env.RPC_URL] : [];
}

let heliusCursor = 0;
/**
 * Helius API keys available to the Wallet/Balance API: every helius-rpc.com RPC in the
 * pool plus HELIUS_API_KEY from env. Returned in rotating order so keys share the load.
 */
export function heliusKeys() {
  const keys = [];
  for (const url of poolUrls()) {
    try {
      const u = new URL(url);
      const k = u.searchParams.get("api-key");
      if (k && /(^|\.)helius-rpc\.com$/.test(u.hostname) && !keys.includes(k)) keys.push(k);
    } catch { /* ignore malformed */ }
  }
  const env = process.env.HELIUS_API_KEY?.trim();
  if (env && !keys.includes(env)) keys.push(env);
  if (!keys.length) return [];
  const start = heliusCursor++ % keys.length;
  return keys.map((_, i) => keys[(start + i) % keys.length]);
}

function stat(url) {
  let s = stats.get(url);
  if (!s) stats.set(url, (s = { ok: 0, fail: 0, cooldownUntil: 0, lastMs: null, lastError: null }));
  return s;
}

export function rpcStats(url) {
  return { ...stat(url) };
}

/** Clears cooldown after a successful manual health check. */
export function markHealthy(url) {
  const s = stat(url);
  s.cooldownUntil = 0;
  s.lastError = null;
}

export function listRpcs() {
  const { rpcs } = read();
  return { rpcs: rpcs.map((r) => ({ ...r })), envFallback: !rpcs.length && Boolean(process.env.RPC_URL) };
}

/**
 * Order to try RPCs for one request: round-robin start, RPCs on cooldown last
 * (still tried if everything else failed, so the bot never ends up with zero RPCs).
 */
export function nextOrder(urls = poolUrls(), now = Date.now()) {
  if (!urls.length) return [];
  const start = cursor++ % urls.length;
  const rotated = urls.map((_, i) => urls[(start + i) % urls.length]);
  const ready = rotated.filter((u) => stat(u).cooldownUntil <= now);
  const cooling = rotated.filter((u) => stat(u).cooldownUntil > now);
  return [...ready, ...cooling];
}

const retryable = (status) => status === 429 || status >= 500;

/** fetch() used by the Connection: rotates every request across the pool with failover. */
export function makeRotatingFetch(baseFetch = globalThis.fetch) {
  return async function rotatingFetch(_endpoint, init) {
    const order = nextOrder();
    if (!order.length) throw new Error("RPC belum di-set. Buka 🌐 RPC → ➕ Add RPC.");
    let lastError = null;
    let lastResponse = null;
    for (const url of order) {
      const s = stat(url);
      const t0 = Date.now();
      try {
        const res = await baseFetch(url, init);
        s.lastMs = Date.now() - t0;
        if (retryable(res.status)) {
          s.fail++; s.lastError = `HTTP ${res.status}`; s.cooldownUntil = Date.now() + COOLDOWN_MS;
          lastResponse = res;
          continue;
        }
        s.ok++; s.lastError = null; s.cooldownUntil = 0;
        return res;
      } catch (e) {
        s.fail++; s.lastError = "tidak bisa terhubung"; s.cooldownUntil = Date.now() + COOLDOWN_MS;
        lastError = e;
      }
    }
    if (lastResponse) return lastResponse;
    throw lastError ?? new Error("Semua RPC gagal");
  };
}

/**
 * fetch() that sticks to ONE RPC for a whole multi-tx operation (withdraw then add, open then
 * fund). Rotating mid-operation lets the next tx be simulated on an RPC that has not seen the
 * previous one yet (stale balance / account not created). Falls over only when the pinned RPC
 * errors (429/5xx/unreachable), then sticks to the next one.
 */
export function makePinnedFetch(baseFetch = globalThis.fetch, initialOrder = null) {
  let order = initialOrder ? [...initialOrder] : null;
  return async function pinnedFetch(_endpoint, init) {
    if (!order) order = nextOrder();
    if (!order.length) throw new Error("RPC belum di-set. Buka 🌐 RPC → ➕ Add RPC.");
    let lastError = null;
    let lastResponse = null;
    for (let i = 0; i < order.length; i++) {
      const url = order[0];
      const s = stat(url);
      const t0 = Date.now();
      try {
        const res = await baseFetch(url, init);
        s.lastMs = Date.now() - t0;
        if (!retryable(res.status)) {
          s.ok++; s.lastError = null; s.cooldownUntil = 0;
          return res;
        }
        s.fail++; s.lastError = `HTTP ${res.status}`; s.cooldownUntil = Date.now() + COOLDOWN_MS;
        lastResponse = res;
      } catch (e) {
        s.fail++; s.lastError = "tidak bisa terhubung"; s.cooldownUntil = Date.now() + COOLDOWN_MS;
        lastError = e;
      }
      order.push(order.shift()); // pin moves to the next RPC
    }
    if (lastResponse) return lastResponse;
    throw lastError ?? new Error("Semua RPC gagal");
  };
}

/** New Connection pinned to one RPC; create one per write operation. The websocket used for
 * confirmations is the same RPC as the HTTP calls, so "confirmed" means confirmed there. */
export function getPinnedConnection() {
  const urls = poolUrls();
  if (!urls.length) throw new Error("RPC belum di-set. Buka 🌐 RPC → ➕ Add RPC.");
  const order = nextOrder(urls);
  return new Connection(order[0], { commitment: "confirmed", fetch: makePinnedFetch(globalThis.fetch, order) });
}

/**
 * Shared Connection over the whole pool. The first RPC is only the nominal endpoint
 * (also used for websocket confirmations); every HTTP request is rotated.
 */
export function getConnection() {
  const urls = poolUrls();
  if (!urls.length) throw new Error("RPC belum di-set. Buka 🌐 RPC → ➕ Add RPC.");
  const key = urls.join("\n");
  if (cached.key !== key) {
    cached = { key, conn: new Connection(urls[0], { commitment: "confirmed", fetch: makeRotatingFetch() }) };
  }
  return cached.conn;
}

/** Health check: returns { ok, ms, slot } or { ok:false, error } without leaking the URL. */
export async function probeRpc(url, timeoutMs = 6000) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "confirmed" }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Date.now() - t0;
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const j = await res.json();
    if (!Number.isFinite(j?.result)) return { ok: false, error: j?.error?.message ? "RPC error" : "respon tidak valid" };
    return { ok: true, ms, slot: j.result };
  } catch (e) {
    return { ok: false, error: e?.name === "TimeoutError" ? "timeout" : "tidak bisa terhubung" };
  }
}

/** Adds an RPC to the pool after a successful probe. */
export async function addRpc(input, probe = probeRpc) {
  const url = normalizeRpcInput(input);
  const d = read();
  if (d.rpcs.some((r) => r.url === url)) return { url, existed: true };
  if (d.rpcs.length >= MAX_RPCS) throw new Error(`Maksimal ${MAX_RPCS} RPC. Hapus salah satu dulu.`);
  const health = await probe(url);
  if (!health.ok) throw new Error(`RPC gagal dites (${health.error}). Tidak disimpan.`);
  d.rpcs.push({ id: randomBytes(4).toString("hex"), url, added_at: new Date().toISOString() });
  write(d);
  return { url, existed: false, health };
}

/** Removes an RPC by its stable id. */
export function removeRpc(id) {
  const d = read();
  const r = d.rpcs.find((x) => x.id === id);
  if (!r) return false;
  d.rpcs = d.rpcs.filter((x) => x.id !== id);
  stats.delete(r.url);
  write(d);
  return true;
}
