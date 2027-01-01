import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { evmEnv, evmDisabled } from "../pulse-evm.js";
import { routeUpdate, setEvmEngine, hubEnabled, forwardToEvm, HUB_TEXT } from "../bot/hub.js";

test("pulse: EVM engine reuses the Telegram chat id and keeps data in STORE_DIR/evm-data", () => {
  const { dir, env } = evmEnv({ STORE_DIR: "/data/pulse", TELEGRAM_CHAT_ID: "777" });
  assert.equal(dir, path.join("/data/pulse", "evm-data"));
  assert.equal(env.TELEGRAM_USER_IDS, "777");
  assert.equal(env.WALLETS_PATH, "/data/pulse/evm-data/wallets.json");
  assert.equal(env.DB_PATH, "/data/pulse/evm-data/bot.json");
  assert.equal(env.EVM_RPCS_PATH, "/data/pulse/evm-data/rpcs.json");
  assert.equal(env.DLMM_STORE_DIR, "/data/pulse");
});

test("pulse: allowed user ids win over chat id; explicit paths are kept", () => {
  const { env } = evmEnv({ STORE_DIR: "/s", TELEGRAM_CHAT_ID: "1", TELEGRAM_ALLOWED_USER_IDS: "2,3", DB_PATH: "/x/db.json" });
  assert.equal(env.TELEGRAM_USER_IDS, "2,3");
  assert.equal(env.DB_PATH, "/x/db.json");
});

test("pulse: EVM=off disables the EVM engine", () => {
  assert.equal(evmDisabled({ EVM: "off" }), true);
  assert.equal(evmDisabled({ EVM: "false" }), true);
  assert.equal(evmDisabled({}), false);
});

test("pulse: router hands EVM updates to the in-process engine", async () => {
  const got = [];
  setEvmEngine(null);
  assert.equal(hubEnabled(), false);
  await assert.rejects(() => forwardToEvm({ update_id: 1 }), /EVM engine not running/);
  setEvmEngine({ handleUpdate: (u) => got.push(u) });
  assert.equal(hubEnabled(), true);
  const r = routeUpdate({ update_id: 2, callback_query: { id: "1", data: "e:evm:menu", from: { id: 1 } } }, "solana");
  assert.equal(r.to, "evm");
  await forwardToEvm(r.update);
  assert.equal(got.length, 1);
  assert.equal(got[0].callback_query.data, "e:evm:menu");
  assert.match(HUB_TEXT, /Pulse LP/);
  setEvmEngine(null);
});
