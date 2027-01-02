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
  if (!isPublicRpcHost(u.hostname)) throw new Error("RPC harus domain publik (bukan IP / localhost).");
  return u.href;
}

/**
 * RPC hosts must be public domain names. IP literals, localhost and internal suffixes are
 * refused so the RPC field can never point the bot at services on the VPS or its network.
 * (The worker's systemd unit also blocks private / loopback IPs at the network level.)
 */
export function isPublicRpcHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!h || h.length > 253) return false;
  if (h.startsWith("[") || h.includes(":")) return false; // IPv6 literal
  if (/^[0-9.]+$/.test(h)) return false; // IPv4 literal (also 127.1, 2130706433)
  if (/^0x[0-9a-f]+$/i.test(h)) return false; // hex IPv4
  if (!h.includes(".")) return false; // single label (localhost, intranet names)
  if (/(^|\.)(localhost|local|internal|lan|home|intranet|corp|localdomain)$/.test(h)) return false;
  return /^[a-z0-9.-]+$/.test(h);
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
  return envUrls();
}

/** Env pool: RPC_URLS (comma list, e.g. RPCs shared by the admin) or RPC_URL. */
function envUrls() {
  const list = String(process.env.RPC_URLS || "").split(",").map((s) => s.trim()).filter((s) => /^https:\/\//.test(s));
  if (list.length) return list.slice(0, MAX_RPCS);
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
  return { rpcs: rpcs.map((r) => ({ ...r })), envFallback: !rpcs.length && envUrls().length > 0, shared: process.env.PULSE_SHARED_RPC === "1" };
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

// ─── Read-your-writes for multi-tx actions ─────────────────────────
// One RPC URL (Helius) is load-balanced over several nodes, so pinning the URL is not enough:
// after a withdraw confirms, the next read or preflight can land on a node a few slots behind
// and see the old balance ("insufficient lamports") or a missing account (0xbbf). Every
// confirmed tx raises a slot floor; every later read / simulate / send carries it as
// minContextSlot, and a node that has not reached it (-32016) is asked again until one has.

/** JSON-RPC methods that accept minContextSlot -> index of their config object in params. */
export const MIN_SLOT_CONFIG_INDEX = {
  getAccountInfo: 1, getBalance: 1, getMultipleAccounts: 1, getProgramAccounts: 1,
  getTokenAccountsByOwner: 2, getTokenAccountBalance: 1,
  getLatestBlockhash: 0, getEpochInfo: 0, getSlot: 0, getBlockHeight: 0,
  getSignaturesForAddress: 1, isBlockhashValid: 1, sendTransaction: 1, simulateTransaction: 1,
};

/** Copy of one JSON-RPC request with minContextSlot >= floor (unchanged if not applicable). */
export function withMinContextSlot(req, floor) {
  const i = MIN_SLOT_CONFIG_INDEX[req?.method];
  if (i === undefined || !(floor > 0)) return req;
  const params = Array.isArray(req.params) ? [...req.params] : [];
  if (params.length < i) return req; // missing positional args: leave it to the RPC to reject
  const cfg = params[i] && typeof params[i] === "object" ? params[i] : {};
  params[i] = { ...cfg, minContextSlot: Math.max(Number(cfg.minContextSlot) || 0, floor) };
  return { ...req, params };
}

const isBehind = (body) => (Array.isArray(body) ? body : [body]).some((r) => r?.error?.code === -32016);

/**
 * Wrap a pinned fetch with the slot floor. `state.floor` is raised by the Connection after
 * each confirmed tx. While the node answering is behind the floor, the same request is
 * repeated (another node behind the same URL usually has it) for up to `waitMs`.
 */
/** Slot a getLatestBlockhash answer was read at (0 when not one). */
function blockhashSlot(req, parsed) {
  if (req?.method !== "getLatestBlockhash") return 0;
  return Number(parsed?.result?.context?.slot) || 0;
}

export function makeFloorFetch(innerFetch, state, { waitMs = 15_000, delayMs = 400 } = {}) {
  // A blockhash only exists on nodes that reached the slot it was read at. Raising the floor
  // to that slot makes the simulate/send that uses it go to a node that knows it; otherwise a
  // lagging node behind the same URL answers "Blockhash not found".
  const learn = async (res, reqs) => {
    if (!reqs.some((r) => r?.method === "getLatestBlockhash")) return res;
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    (Array.isArray(parsed) ? parsed : [parsed]).forEach((x, i) => {
      const slot = blockhashSlot(reqs[i] ?? reqs[0], x);
      if (slot > state.floor) state.floor = slot;
    });
    return new Response(text, { status: res.status, statusText: res.statusText, headers: { "content-type": "application/json" } });
  };
  return async function floorFetch(endpoint, init) {
    if (typeof init?.body !== "string") return innerFetch(endpoint, init);
    let body;
    try { body = JSON.parse(init.body); } catch { return innerFetch(endpoint, init); }
    const all = Array.isArray(body) ? body : [body];
    if (!(state.floor > 0)) return learn(await innerFetch(endpoint, init), all);
    const reqs = all;
    const patched = reqs.map((r) => withMinContextSlot(r, state.floor));
    if (patched.every((r, i) => r === reqs[i])) return learn(await innerFetch(endpoint, init), reqs);
    const next = { ...init, body: JSON.stringify(Array.isArray(body) ? patched : patched[0]) };
    const end = Date.now() + waitMs;
    for (;;) {
      const res = await innerFetch(endpoint, next);
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      if (!parsed || !isBehind(parsed) || Date.now() >= end) {
        (Array.isArray(parsed) ? parsed : [parsed]).forEach((x, i) => {
          const slot = blockhashSlot(reqs[i] ?? reqs[0], x);
          if (slot > state.floor) state.floor = slot;
        });
        // Body was read as text: rebuild the Response without the original length/encoding headers.
        return new Response(text, { status: res.status, statusText: res.statusText, headers: { "content-type": "application/json" } });
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  };
}

/** New Connection pinned to one RPC; create one per write operation. The websocket used for
 * confirmations is the same RPC as the HTTP calls, so "confirmed" means confirmed there.
 * Reads after a confirmed tx always see that tx (slot floor, see above). */
export function getPinnedConnection({ baseFetch = globalThis.fetch } = {}) {
  const urls = poolUrls();
  if (!urls.length) throw new Error("RPC belum di-set. Buka 🌐 RPC → ➕ Add RPC.");
  const order = nextOrder(urls);
  const state = { floor: 0 };
  const conn = new Connection(order[0], { commitment: "confirmed", fetch: makeFloorFetch(makePinnedFetch(baseFetch, order), state) });
  const confirm = conn.confirmTransaction.bind(conn);
  conn.confirmTransaction = async (...args) => {
    const res = await confirm(...args);
    if (!res?.value?.err) conn.raiseMinContextSlot(res?.context?.slot);
    return res;
  };
  conn.raiseMinContextSlot = (slot) => { if (Number(slot) > state.floor) state.floor = Number(slot); };
  conn.minContextSlot = () => state.floor;
  return conn;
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
