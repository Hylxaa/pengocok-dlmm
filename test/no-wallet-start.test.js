import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import bs58 from "bs58";
import { Keypair } from "@solana/web3.js";

// Exercise the real entrypoint and Telegram router without a signer or network.
const entrypoint = new URL("../bot.js", import.meta.url).href;
const kp = Keypair.generate();
const secret = bs58.encode(kp.secretKey);
const address = kp.publicKey.toBase58();

const harness = `
import assert from "node:assert/strict";
const sent = [], deleted = [], markups = [];
let requests = 0;
const owner = { id: 123, type: "private" };
const cb = (id, data, sender = 123) => ({ update_id: id, callback_query: {
  id: String(id), data, from: { id: sender }, message: { chat: owner, message_id: 1 },
} });
const msg = (id, text) => ({ update_id: id, message: { message_id: 900 + id, text, chat: owner, from: { id: 123 } } });
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (url.host === "good.example") return Response.json({ jsonrpc: "2.0", id: 1, result: 123 });
  assert.equal(url.host, "api.telegram.org", "walletless UI must not call Solana or Meteora");
  const method = url.pathname.split("/").at(-1);
  if (method === "getUpdates") {
    if (requests++ === 0) return Response.json({ ok: true, result: [
      msg(1, "/start"), msg(2, "/settings"), msg(3, "/balance"), msg(4, "/positions"), msg(5, "/deploy"),
      cb(6, "dep:go"), cb(7, "pos:claim:go"), cb(8, "pos:exit:go"), cb(9, "bal", 321),
      msg(10, "So11111111111111111111111111111111111111112"),
      cb(11, "wal"), msg(12, ${JSON.stringify(secret)}),   // stray key paste: deleted, not stored
      cb(13, "wal:add"), msg(14, ${JSON.stringify(secret)}), // proper import from the menu
      msg(15, "https://stray.example/?api-key=leak"),          // stray RPC paste: deleted, not stored
      cb(16, "rpc"), cb(17, "rpc:add"), msg(18, "https://good.example/?api-key=secretkey"),
      msg(19, "🏠 Home"),
    ] });
    setTimeout(() => {
      assert(deleted.includes(915) && deleted.includes(918), "both RPC messages must be deleted");
      const kb = markups.filter(m => m?.keyboard);
      assert(kb.length >= 2, "reply keyboard installed on startup and /start");
      assert.deepEqual(kb[0].keyboard, [[{ text: "🏠 Home" }, { text: "📊 Positions" }], [{ text: "⚙️ Settings" }]]);
      assert.equal(kb[0].is_persistent, true);
      assert(sent.filter(x => /Pulse LP · ◎ Solana — pilih aksi/.test(x)).length >= 2, "🏠 Home opens the main menu");
      assert(sent.some(x => /🌐 <b>RPC<\\/b> · 0\\/10 saved/.test(x)));
      assert(sent.some(x => /RPC good\\.example\\/••• ditambah ke rotasi/.test(x)));
      assert(!sent.some(x => /secretkey|leak/.test(x)), "RPC key must never be echoed");
      assert(sent.some(x => /Pulse LP/.test(x)));
      assert(sent.some(x => /Amount presets/.test(x)));
      assert.equal(sent.filter(x => /Wallet belum diimpor/.test(x)).length, 7);
      assert(sent.some(x => /👛 <b>Wallet<\\/b> · 0 saved/.test(x)));
      assert(sent.some(x => /private key, pesannya sudah dihapus/.test(x)));
      assert(deleted.includes(912) && deleted.includes(914), "both key messages must be deleted");
      assert(sent.some(x => /diimpor dan aktif/.test(x)));
      assert(sent.some(x => x.includes(${JSON.stringify(address)}) && x.includes("(active)")));
      assert(!sent.some(x => x.includes(${JSON.stringify(secret)})), "secret must never be echoed");
      assert(!sent.some(x => /Error:|Mengirim transaksi/.test(x)));
      process.exit(0);
    }, 80);
    return new Promise(() => {});
  }
  const body = JSON.parse(options.body);
  if (method === "deleteMessage") deleted.push(body.message_id);
  if (body.text) sent.push(body.text);
  if (body.reply_markup) markups.push(body.reply_markup);
  return Response.json({ ok: true, result: { message_id: 1 } });
};
await import(${JSON.stringify(entrypoint)});
`;

test("bot runs walletless, blocks wallet actions, and imports a wallet from the Telegram menu", () => {
  const cwd = mkdtempSync(join(tmpdir(), "purexbt-walletless-"));
  try {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", harness], {
      cwd, encoding: "utf8", timeout: 8000,
      env: { ...process.env, STORE_DIR: cwd, TELEGRAM_BOT_TOKEN: "123:test", TELEGRAM_CHAT_ID: "123", EVM: "off",
        TELEGRAM_ALLOWED_USER_IDS: "123", WALLET_PRIVATE_KEY: "", RPC_URL: "https://example.invalid", DRY_RUN: "true" },
    });
    assert.equal(child.status, 0, child.stderr || child.stdout || child.error?.message);
    const saved = JSON.parse(readFileSync(join(cwd, "wallets.json"), "utf8"));
    assert.equal(saved.active, address);
    assert.equal(saved.wallets.length, 1, "the stray paste must not have been stored");
    const rpcs = JSON.parse(readFileSync(join(cwd, "rpcs.json"), "utf8"));
    assert.deepEqual(rpcs.rpcs.map((x) => x.url), ["https://good.example/?api-key=secretkey"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
