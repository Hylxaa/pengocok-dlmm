import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dlmm-wallets-"));
process.env.STORE_DIR = dir;
const envKp = Keypair.generate();
process.env.WALLET_PRIVATE_KEY = bs58.encode(envKp.secretKey);

const w = await import("../wallets.js");
const store = await import("../store.js");
const menu = await import("../bot/wallet-menu.js");
store.setWalletScope(() => w.activeAddress());

const a = Keypair.generate();
const b = Keypair.generate();
const A = a.publicKey.toBase58();
const B = b.publicKey.toBase58();
const ENV = envKp.publicKey.toBase58();

test("legacy env wallet is migrated once and becomes active", () => {
  assert.deepEqual(w.listWallets(), { active: ENV, wallets: [ENV] });
  assert.equal(fs.statSync(path.join(dir, "wallets.json")).mode & 0o777, 0o600);
});

test("import accepts base58 and JSON array, becomes active immediately, rejects bad keys without echo", () => {
  assert.equal(w.addWallet(bs58.encode(a.secretKey)).address, A);
  assert.equal(w.activeAddress(), A);
  assert.equal(w.addWallet(JSON.stringify([...b.secretKey])).address, B);
  assert.equal(w.activeAddress(), B);
  assert.equal(w.addWallet(bs58.encode(b.secretKey)).existed, true);
  const bad = "4".repeat(88);
  assert.throws(() => w.addWallet(bad), (e) => !e.message.includes(bad.slice(0, 6)));
  assert.equal(w.getActiveKeypair().publicKey.toBase58(), B);
});

test("history and positions are stored per wallet", () => {
  w.useWallet(A);
  store.addHistory({ position: "PA", pool_name: "A-SOL", pnl_usd: 1 });
  w.useWallet(B);
  assert.deepEqual(store.loadHistory(), []);
  store.addHistory({ position: "PB", pool_name: "B-SOL", pnl_usd: 2 });
  w.useWallet(A);
  assert.deepEqual(store.loadHistory().map((h) => h.position), ["PA"]);
});

test("wallet card and buttons match the requested layout", () => {
  w.useWallet(A);
  const text = menu.walletText();
  assert.match(text, /^👛 <b>Wallet<\/b> · 3 saved\n━+/);
  assert.ok(text.includes(`✅ <b>2.</b> <code>${A}</code> <i>(active)</i>`));
  assert.ok(text.includes(`▫️ <b>1.</b> <code>${ENV}</code>`));
  assert.ok(text.includes("└ 🗑️ Remove — remove the active wallet from the bot (on-chain positions remain)"));
  assert.ok(text.includes("💡 <i>History is stored per wallet"));
  const rows = menu.walletButtons().map((r) => r.map((x) => x.text));
  assert.deepEqual(rows, [
    [`🔀 Pakai 1 · ${ENV.slice(0, 4)}..${ENV.slice(-4)}`],
    [`🔀 Pakai 3 · ${B.slice(0, 4)}..${B.slice(-4)}`],
    ["➕ Add Wallet"], ["🗑️ Remove Active Wallet"], ["💰 Balance", "📊 Positions"], ["⬅️ Menu"],
  ]);
  for (const row of menu.walletButtons()) for (const btn of row) assert.ok(Buffer.byteLength(btn.callback_data) <= 64);
});

test("remove only deletes the expected active wallet and does not resurrect the env wallet", () => {
  assert.equal(w.removeActiveWallet(B), null); // not active
  w.useWallet(ENV);
  assert.equal(w.removeActiveWallet(ENV), ENV);
  assert.ok(!w.listWallets().wallets.includes(ENV));
  assert.equal(w.activeAddress(), A);
  assert.ok(!fs.readFileSync(path.join(dir, "wallets.json"), "utf8").includes(bs58.encode(envKp.secretKey)));
});

test("secret-key paste detection", () => {
  assert.ok(w.looksLikeSecretKey(bs58.encode(a.secretKey)));
  assert.ok(w.looksLikeSecretKey(JSON.stringify([...a.secretKey])));
  assert.ok(!w.looksLikeSecretKey(A)); // public address / token mint
});
