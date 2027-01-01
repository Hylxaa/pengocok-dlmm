// Pulse LP: starts the EVM engine (evm/, TypeScript) inside this Node process.
// Cloners configure nothing extra: the EVM side reuses the Telegram token / chat id from .env
// and keeps its own data files (wallets, RPCs, DB) in STORE_DIR/evm-data.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/** Env the EVM engine needs, derived from the Pulse .env. Only fills what is missing. */
export function evmEnv(env = process.env) {
  const store = env.STORE_DIR || ROOT;
  const dir = path.join(store, "evm-data");
  const out = {
    TELEGRAM_USER_IDS: env.TELEGRAM_USER_IDS || env.TELEGRAM_ALLOWED_USER_IDS || env.TELEGRAM_CHAT_ID || "",
    WALLETS_PATH: env.WALLETS_PATH || path.join(dir, "wallets.json"),
    WALLET_PATH: env.WALLET_PATH || path.join(dir, "hot-wallet.json"),
    DB_PATH: env.DB_PATH || path.join(dir, "bot.json"),
    EVM_RPCS_PATH: env.EVM_RPCS_PATH || path.join(dir, "rpcs.json"),
    DLMM_STORE_DIR: env.DLMM_STORE_DIR || store,
  };
  return { dir, env: out };
}

export const evmDisabled = (env = process.env) => /^(off|false|0|no)$/i.test(String(env.EVM || "").trim());

/** Returns the engine ({ handleUpdate, stop, username }) or null when EVM=off. */
export async function startEvmEngine() {
  if (evmDisabled()) return null;
  const { dir, env } = evmEnv();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [k, v] of Object.entries(env)) if (!process.env[k]) process.env[k] = v;
  // TypeScript loader for evm/ only. Registered after the Solana modules already loaded.
  const { register } = await import("tsx/esm/api");
  register();
  const mod = await import("./evm/src/embedded.ts");
  return mod.startEmbedded();
}
