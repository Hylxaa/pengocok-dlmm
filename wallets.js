// Multi-wallet keystore for the Telegram bot. One wallet is active at a time;
// deploy/positions/history/balance always use the active wallet.
// Stored in STORE_DIR/wallets.json (mode 0600, service-owned state dir).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = () => path.join(process.env.STORE_DIR || __dirname, "wallets.json");

const listeners = new Set();
const keypairs = new Map();
let envChecked = false;

function read() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE(), "utf8"));
    return {
      active: typeof d.active === "string" ? d.active : null,
      wallets: Array.isArray(d.wallets) ? d.wallets.filter((w) => w?.address && w?.secret) : [],
      env_seeded: d.env_seeded ?? null,
    };
  } catch {
    return { active: null, wallets: [], env_seeded: null };
  }
}

function write(d) {
  const tmp = `${FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

/** Accepts a base58 secret key or a JSON byte array (Phantom/solana-keygen). */
export function parseSecretKey(input) {
  let bytes;
  try {
    const t = String(input).trim();
    bytes = t.startsWith("[") ? Uint8Array.from(JSON.parse(t)) : bs58.decode(t);
    if (bytes.length !== 64) throw new Error();
    return Keypair.fromSecretKey(Uint8Array.from(bytes)); // own copy; also verifies the public key
  } catch {
    // Never echo any part of the input back.
    throw new Error("Private key tidak valid (butuh secret key 64 byte, base58 atau array JSON).");
  } finally {
    bytes?.fill(0);
  }
}

/** True when a free-text message looks like a pasted secret key. */
export function looksLikeSecretKey(text) {
  const t = String(text).trim();
  if (/^[1-9A-HJ-NP-Za-km-z]{85,90}$/.test(t)) return true;
  return /^\[\s*\d{1,3}(\s*,\s*\d{1,3}){63}\s*\]$/.test(t);
}

function load() {
  const d = read();
  // One-time migration of the legacy single-wallet env var. Recorded so that
  // removing that wallet in Telegram does not resurrect it on the next restart.
  if (!envChecked) {
    envChecked = true;
    const env = process.env.WALLET_PRIVATE_KEY?.trim();
    if (env) {
      try {
        const kp = parseSecretKey(env);
        const address = kp.publicKey.toBase58();
        if (d.env_seeded !== address) {
          if (!d.wallets.some((w) => w.address === address)) {
            d.wallets.push({ address, secret: bs58.encode(kp.secretKey) });
          }
          d.active ??= address;
          d.env_seeded = address;
          write(d);
        }
      } catch { /* invalid env key: ignore, wallet menu still works */ }
    }
  }
  if (!d.wallets.some((w) => w.address === d.active)) d.active = d.wallets[0]?.address ?? null;
  return d;
}

function changed() {
  for (const fn of listeners) fn();
}

export function onWalletChange(fn) {
  listeners.add(fn);
}

export function listWallets() {
  const d = load();
  return { active: d.active, wallets: d.wallets.map((w) => w.address) };
}

export function activeAddress() {
  return load().active;
}

export function getActiveKeypair() {
  const d = load();
  const w = d.wallets.find((x) => x.address === d.active);
  if (!w) throw new Error("Wallet belum diimpor");
  let kp = keypairs.get(w.address);
  if (!kp) {
    kp = Keypair.fromSecretKey(bs58.decode(w.secret));
    keypairs.set(w.address, kp);
  }
  return kp;
}

/** Keypair of a saved wallet by address (for background jobs bound to a wallet). */
export function getKeypairFor(address) {
  const w = load().wallets.find((x) => x.address === address);
  if (!w) return null;
  let kp = keypairs.get(w.address);
  if (!kp) {
    kp = Keypair.fromSecretKey(bs58.decode(w.secret));
    keypairs.set(w.address, kp);
  }
  return kp;
}

/** Imports a wallet and makes it active immediately. */
export function addWallet(input) {
  const kp = parseSecretKey(input);
  const address = kp.publicKey.toBase58();
  const d = load();
  const existed = d.wallets.some((w) => w.address === address);
  if (!existed) d.wallets.push({ address, secret: bs58.encode(kp.secretKey) });
  d.active = address;
  write(d);
  changed();
  return { address, existed };
}

/** Activates a saved wallet by address (stable across list changes). */
export function useWallet(address) {
  const d = load();
  if (!d.wallets.some((w) => w.address === address)) return false;
  d.active = address;
  write(d);
  changed();
  return true;
}

/** Removes the given wallet only if it is still the active one. */
export function removeActiveWallet(expectedAddress) {
  const d = load();
  if (!d.active || d.active !== expectedAddress) return null;
  d.wallets = d.wallets.filter((w) => w.address !== expectedAddress);
  keypairs.delete(expectedAddress);
  d.active = d.wallets[0]?.address ?? null;
  write(d);
  changed();
  return expectedAddress;
}
