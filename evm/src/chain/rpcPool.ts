// EVM RPC pool, same idea as the Solana bot's 🌐 RPC menu:
// - RPCs bos saves (usually Alchemy) plus the private RPCs from .env are used in ROTATION:
//   every JSON-RPC request goes to the next one (round-robin).
// - An RPC that answers 429 / 5xx / rate-limit / capacity errors or cannot be reached is
//   skipped for COOLDOWN_MS and the same request moves on.
// - Public RPCs are the BACKUP: only used once every rotation RPC is limited or down.
// Saved RPCs live in data/rpcs.json (0600, gitignored). URLs are never logged in full.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { keccak256, type Hex } from 'viem';
import { SUPPORTED_CHAIN_IDS, type SupportedChainId } from '../config.js';

export const MAX_RPCS_PER_CHAIN = 10;
export const COOLDOWN_MS = 30_000;
const TRY_TIMEOUT_MS = 8_000;

/** Public backups, checked live (eth_chainId) on 2026-12-31. */
export const PUBLIC_RPCS: Record<SupportedChainId, string[]> = {
  4663: ['https://rpc.mainnet.chain.robinhood.com', 'https://robinhood-rpc.publicnode.com'],
  8453: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'],
  56: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org', 'https://1rpc.io/bnb'],
  1: ['https://ethereum-rpc.publicnode.com', 'https://1rpc.io/eth'],
};

/** Alchemy network slug per chain (a bare Alchemy key is expanded to these). */
export const ALCHEMY_NET: Record<SupportedChainId, string> = {
  4663: 'robinhood-mainnet',
  8453: 'base-mainnet',
  56: 'bnb-mainnet',
  1: 'eth-mainnet',
};

export type SavedRpc = { id: string; chainId: SupportedChainId; url: string; addedAt: number };

const file = () => path.resolve(process.env.EVM_RPCS_PATH ?? './data/rpcs.json');

type Store = { rpcs: SavedRpc[]; /** sha256 of .env RPC URLs bos deleted from the menu */ removed: string[] };

function load(): Store {
  try {
    const d = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Store>;
    const rpcs = (d.rpcs ?? []).filter(
      (r) => typeof r?.url === 'string' && typeof r?.id === 'string' && (SUPPORTED_CHAIN_IDS as readonly number[]).includes(r.chainId),
    );
    return { rpcs, removed: Array.isArray(d.removed) ? d.removed.filter((x) => typeof x === 'string') : [] };
  } catch {
    return { rpcs: [], removed: [] };
  }
}
const read = (): SavedRpc[] => load().rpcs;

function save(st: Store): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
  fs.chmodSync(file(), 0o600);
}
function write(rpcs: SavedRpc[]): void {
  save({ ...load(), rpcs });
}

/** Stable id for a URL / key that never reveals it (callback data, removed list). */
export const urlId = (u: string): string => createHash('sha256').update(u.trim().replace(/\/+$/, '')).digest('hex').slice(0, 10);
const removedSet = (): Set<string> => new Set(load().removed);

const norm = (u: string) => u.trim().replace(/\/+$/, '');
const isPublic = (chainId: SupportedChainId, url: string) =>
  PUBLIC_RPCS[chainId].some((p) => norm(p) === norm(url));

// ─── env RPCs (RPC_<id>, RPC_<id>_2..6) ─────────────────────────
let envCache: Partial<Record<SupportedChainId, string[]>> | null = null;
function envRpcs(chainId: SupportedChainId): string[] {
  if (!envCache) envCache = {};
  if (!envCache[chainId]) {
    const out: string[] = [];
    const a = process.env[`RPC_${chainId}`]?.trim();
    if (a) out.push(a);
    for (let i = 2; i <= 6; i++) {
      const v = process.env[`RPC_${chainId}_${i}`]?.trim();
      if (v) out.push(v);
    }
    envCache[chainId] = out;
  }
  return envCache[chainId]!;
}

export function listSaved(chainId?: SupportedChainId): SavedRpc[] {
  const all = read();
  return chainId == null ? all : all.filter((r) => r.chainId === chainId);
}

/** Rotation list: saved RPCs, then private .env RPCs (public ones in .env go to backup). */
export function rotationUrls(chainId: SupportedChainId): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (u: string) => {
    const k = norm(u);
    if (!seen.has(k) && !isPublic(chainId, u)) { seen.add(k); out.push(u); }
  };
  const gone = removedSet();
  for (const r of listSaved(chainId)) add(r.url);
  for (const u of envRpcs(chainId)) if (!gone.has(urlId(u))) add(u);
  return out;
}

/** "Alchemy ••••ab12" for an Alchemy URL (last 4 of the key, enough to tell keys apart). */
export function alchemyKeyOf(url: string): string | null {
  return url.match(/\.g\.alchemy\.com\/v2\/([A-Za-z0-9_-]+)/)?.[1] ?? null;
}
export function rpcLabel(url: string): string {
  const k = alchemyKeyOf(url);
  return k ? `Alchemy ••••${k.slice(-4)}` : maskRpc(url);
}

/** Every rotation RPC with where it comes from, for the menu. */
export function rotationEntries(chainId: SupportedChainId): { url: string; id: string; source: 'saved' | 'env' }[] {
  const saved = new Set(listSaved(chainId).map((r) => norm(r.url)));
  return rotationUrls(chainId).map((url) => ({ url, id: urlId(url), source: saved.has(norm(url)) ? 'saved' : 'env' }));
}

/** Delete one rotation RPC: saved ones are dropped, .env ones are hidden (the .env file is not edited). */
export function removeUrl(chainId: SupportedChainId, id: string): boolean {
  const st = load();
  const hit = rotationUrls(chainId).find((u) => urlId(u) === id);
  if (!hit) return false;
  const before = st.rpcs.length;
  st.rpcs = st.rpcs.filter((r) => !(r.chainId === chainId && norm(r.url) === norm(hit)));
  if (st.rpcs.length === before && !st.removed.includes(id)) st.removed.push(id);
  save(st);
  return true;
}

/** Delete an Alchemy key from every chain. Returns how many RPCs went. */
export function removeAlchemyKey(keyId: string): number {
  let n = 0;
  for (const id of SUPPORTED_CHAIN_IDS) {
    for (const u of rotationUrls(id)) {
      const k = alchemyKeyOf(u);
      if (k && urlId(k) === keyId && removeUrl(id, urlId(u))) n++;
    }
  }
  return n;
}

/** Backup list: public RPCs (from .env and built in), used only when rotation is all down. */
export function backupUrls(chainId: SupportedChainId): string[] {
  // Local fork tests must never fall back to the real chain.
  if (process.env.EVM_RPC_BACKUP === 'off') return [];
  const out: string[] = [];
  const seen = new Set(rotationUrls(chainId).map(norm));
  for (const u of [...envRpcs(chainId).filter((u) => isPublic(chainId, u)), ...PUBLIC_RPCS[chainId]]) {
    const k = norm(u);
    if (!seen.has(k)) { seen.add(k); out.push(u); }
  }
  return out;
}

/** Every URL the chain may use (for code that needs e.g. "any Alchemy endpoint"). */
export function allUrls(chainId: SupportedChainId): string[] {
  return [...rotationUrls(chainId), ...backupUrls(chainId)];
}

// ─── stats / order ──────────────────────────────────────────────
type Stat = { ok: number; fail: number; cooldownUntil: number; lastMs: number | null; lastError: string | null };
const stats = new Map<string, Stat>();
const cursors = new Map<SupportedChainId, number>();

function stat(url: string): Stat {
  let s = stats.get(url);
  if (!s) stats.set(url, (s = { ok: 0, fail: 0, cooldownUntil: 0, lastMs: null, lastError: null }));
  return s;
}
export const rpcStats = (url: string): Stat => ({ ...stat(url) });
export function markHealthy(url: string): void {
  const s = stat(url);
  s.cooldownUntil = 0;
  s.lastError = null;
}

// After a tx is sent / confirmed on one RPC, the next reads stick to it for a short while so
// the follow-up (simulate after approve, receipt, next mint) never hits a node a block behind.
const STICKY_MS = 20_000;
const sticky = new Map<SupportedChainId, { url: string; until: number }>();
export function stickTo(chainId: SupportedChainId, url: string, now = Date.now()): void {
  sticky.set(chainId, { url, until: now + STICKY_MS });
}

/** Try order for one request: rotation (round-robin, cooling ones last), then backups. */
export function nextOrder(chainId: SupportedChainId, now = Date.now()): string[] {
  const st = sticky.get(chainId);
  if (st && st.until > now && stat(st.url).cooldownUntil <= now) {
    const rest = baseOrder(chainId, now).filter((u) => u !== st.url);
    return [st.url, ...rest];
  }
  return baseOrder(chainId, now);
}

function baseOrder(chainId: SupportedChainId, now: number): string[] {
  const rot = rotationUrls(chainId);
  const back = backupUrls(chainId);
  const ready = (l: string[]) => l.filter((u) => stat(u).cooldownUntil <= now);
  const cooling = (l: string[]) => l.filter((u) => stat(u).cooldownUntil > now);
  let rotated: string[] = [];
  if (rot.length) {
    const c = cursors.get(chainId) ?? 0;
    cursors.set(chainId, c + 1);
    const start = c % rot.length;
    rotated = rot.map((_, i) => rot[(start + i) % rot.length]!);
  }
  // Everything cooling still gets a last try, so a chain never ends up with zero RPCs.
  return [...ready(rotated), ...ready(back), ...cooling(rotated), ...cooling(back)];
}

const LIMIT_MSG = /rate.?limit|capacity|too many requests|request limit|compute units|exceeded the quota|daily request|throughput|limit exceeded/i;

/** JSON-RPC errors that mean "this RPC can't serve it now" (try the next), not "the call failed". */
export function isRpcSideError(code: number | undefined, message: string): boolean {
  if (/revert/i.test(message)) return false;
  if (code === 429 || code === -32005 || code === -32601) return true;
  if (code === -32603) return true; // internal error of the node itself
  return LIMIT_MSG.test(message);
}

class JsonRpcError extends Error {
  code: number;
  data?: unknown;
  constructor(e: { code: number; message: string; data?: unknown }) {
    super(e.message);
    this.code = e.code;
    this.data = e.data;
  }
}

type FetchLike = typeof fetch;
let reqId = 1;
type Attempt = { kind: 'ok'; result: unknown } | { kind: 'callError'; error: JsonRpcError } | { kind: 'skip'; error: unknown; maybeSent: boolean };

async function attempt(url: string, method: string, params: unknown, fetchImpl: FetchLike): Promise<Attempt> {
  const s = stat(url);
  const t0 = Date.now();
  const cool = (why: string, error: unknown, maybeSent = false): Attempt => {
    s.fail++; s.lastError = why; s.cooldownUntil = Date.now() + COOLDOWN_MS;
    return { kind: 'skip', error, maybeSent };
  };
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: reqId++, method, params: params ?? [] }),
      signal: AbortSignal.timeout(TRY_TIMEOUT_MS),
    });
  } catch (e) {
    return cool('tidak bisa terhubung', e, true);
  }
  s.lastMs = Date.now() - t0;
  if (res.status === 429 || res.status === 403 || res.status >= 500) return cool(`HTTP ${res.status}`, new Error(`HTTP ${res.status}`));
  let body: { result?: unknown; error?: { code: number; message: string; data?: unknown } };
  try {
    body = (await res.json()) as typeof body;
  } catch (e) {
    return cool('jawaban rusak', e);
  }
  if (body.error) {
    const err = new JsonRpcError({ ...body.error, message: String(body.error.message ?? '') });
    if (isRpcSideError(err.code, err.message)) return cool(err.message.slice(0, 60), err);
    s.ok++; s.lastError = null; s.cooldownUntil = 0;
    return { kind: 'callError', error: err };
  }
  s.ok++; s.lastError = null; s.cooldownUntil = 0;
  return { kind: 'ok', result: body.result };
}

/** EIP-1193 request() over the pool, with failover. */
export function makePoolRequest(chainId: SupportedChainId, fetchImpl: FetchLike = fetch) {
  return async function request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    let lastErr: unknown = null;
    let sentSomewhere = false;
    for (const url of nextOrder(chainId)) {
      const r = await attempt(url, method, params, fetchImpl);
      if (r.kind === 'ok') {
        if (method === 'eth_sendRawTransaction' || (method === 'eth_getTransactionReceipt' && r.result)) stickTo(chainId, url);
        return r.result;
      }
      if (r.kind === 'callError') {
        // An earlier RPC timed out after accepting the tx: this one already knows it.
        if (method === 'eth_sendRawTransaction' && sentSomewhere && /already known|known transaction|nonce too low|already imported/i.test(r.error.message)) {
          return keccak256((params as Hex[])[0]!);
        }
        throw r.error;
      }
      if (r.maybeSent && method === 'eth_sendRawTransaction') sentSomewhere = true;
      lastErr = r.error;
    }
    throw lastErr ?? new Error('Semua RPC gagal');
  };
}

// ─── add / remove / probe ───────────────────────────────────────

/** Display form that never shows the key. */
export function maskRpc(url: string): string {
  try {
    const u = new URL(url);
    const secret = u.search.length > 1 || u.pathname.length > 1;
    return `${u.host}${secret ? '/•••' : ''}`;
  } catch {
    return 'invalid';
  }
}

const ALCHEMY_KEY = /^[A-Za-z0-9_-]{20,48}$/;

/**
 * RPC hosts must be public domain names: no IP literals, localhost or internal suffixes, so the
 * RPC field can never point the bot at services on the VPS. Same rule as the Solana side.
 */
export function isPublicRpcHost(hostname: string): boolean {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h || h.length > 253) return false;
  if (h.startsWith('[') || h.includes(':')) return false;
  if (/^[0-9.]+$/.test(h)) return false;
  if (/^0x[0-9a-f]+$/i.test(h)) return false;
  if (!h.includes('.')) return false;
  if (/(^|\.)(localhost|local|internal|lan|home|intranet|corp|localdomain)$/.test(h)) return false;
  return /^[a-z0-9.-]+$/.test(h);
}
const HEX64 = /^(0x)?[0-9a-fA-F]{64}$/;

/** True for text the RPC prompt accepts: https URL or a bare Alchemy key (never a 64-hex). */
export function looksLikeRpcInput(text: string): boolean {
  const t = text.trim();
  if (HEX64.test(t)) return false;
  return /^https:\/\/\S+$/i.test(t) || ALCHEMY_KEY.test(t);
}

export async function probeRpc(url: string, fetchImpl: FetchLike = fetch): Promise<{ ok: boolean; ms: number; chainId?: number; error?: string }> {
  const t0 = Date.now();
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: AbortSignal.timeout(TRY_TIMEOUT_MS),
    });
    const ms = Date.now() - t0;
    if (!res.ok) return { ok: false, ms, error: `HTTP ${res.status}` };
    const body = (await res.json()) as { result?: string; error?: { message?: string } };
    if (!body.result) return { ok: false, ms, error: (body.error?.message ?? 'no result').slice(0, 60) };
    // eth_chainId alone does not prove the key has capacity: read a block too
    const bn = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] }),
      signal: AbortSignal.timeout(TRY_TIMEOUT_MS),
    });
    if (!bn.ok) return { ok: false, ms, error: `HTTP ${bn.status}` };
    const b = (await bn.json()) as { result?: string; error?: { message?: string } };
    if (!b.result) return { ok: false, ms, error: (b.error?.message ?? 'no block').slice(0, 60) };
    return { ok: true, ms: Date.now() - t0, chainId: Number(BigInt(body.result)) };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e instanceof Error && /timeout|abort/i.test(e.message) ? 'timeout' : 'tidak bisa terhubung' };
  }
}

export type AddResult = { chainId: SupportedChainId; url: string; status: 'added' | 'exists' | 'full' | 'failed'; ms?: number; error?: string };

/**
 * Add an https RPC URL (chain detected with eth_chainId) or a bare Alchemy key (added for every
 * chain where the key answers). Only RPCs that pass the probe are saved.
 */
export async function addRpcInput(input: string, fetchImpl: FetchLike = fetch): Promise<AddResult[]> {
  const t = input.trim();
  if (HEX64.test(t)) throw new Error('Itu bukan RPC. Jangan kirim private key ke sini.');
  let candidates: { url: string; chainId?: SupportedChainId }[];
  if (/^https:\/\//i.test(t)) {
    const u = new URL(t);
    if (u.username || u.password) throw new Error('URL dengan user:password tidak didukung.');
    if (!isPublicRpcHost(u.hostname)) throw new Error('RPC harus domain publik (bukan IP / localhost).');
    candidates = [{ url: u.href }];
  } else if (ALCHEMY_KEY.test(t)) {
    candidates = SUPPORTED_CHAIN_IDS.map((id) => ({ url: `https://${ALCHEMY_NET[id]}.g.alchemy.com/v2/${t}`, chainId: id }));
  } else {
    throw new Error('Format salah. Kirim URL RPC (https://...) atau API key Alchemy.');
  }
  const results: AddResult[] = [];
  for (const c of candidates) {
    const h = await probeRpc(c.url, fetchImpl);
    const chainId = (h.chainId ?? c.chainId) as SupportedChainId | undefined;
    if (!h.ok || chainId == null || !(SUPPORTED_CHAIN_IDS as readonly number[]).includes(chainId)) {
      results.push({ chainId: (c.chainId ?? chainId ?? 0) as SupportedChainId, url: c.url, status: 'failed', error: h.ok ? `chain ${h.chainId} belum didukung` : h.error });
      continue;
    }
    if (c.chainId != null && c.chainId !== chainId) {
      results.push({ chainId: c.chainId, url: c.url, status: 'failed', error: 'chain id beda' });
      continue;
    }
    const st = load();
    if (st.removed.includes(urlId(c.url))) {
      save({ ...st, removed: st.removed.filter((x) => x !== urlId(c.url)) });
      markHealthy(c.url);
      results.push({ chainId, url: c.url, status: 'added', ms: h.ms });
      continue;
    }
    const all = read();
    if (all.some((r) => norm(r.url) === norm(c.url)) || envRpcs(chainId).some((u) => norm(u) === norm(c.url))) {
      results.push({ chainId, url: c.url, status: 'exists' });
      continue;
    }
    if (all.filter((r) => r.chainId === chainId).length >= MAX_RPCS_PER_CHAIN) {
      results.push({ chainId, url: c.url, status: 'full' });
      continue;
    }
    all.push({ id: randomBytes(4).toString('hex'), chainId, url: c.url, addedAt: Date.now() });
    write(all);
    markHealthy(c.url);
    results.push({ chainId, url: c.url, status: 'added', ms: h.ms });
  }
  return results;
}

export function removeRpc(id: string): boolean {
  const all = read();
  const next = all.filter((r) => r.id !== id);
  if (next.length === all.length) return false;
  write(next);
  return true;
}
