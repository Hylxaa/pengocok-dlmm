// Out-of-range alerts for bot-tracked positions (notice only, no automatic action).
import { PublicKey } from "@solana/web3.js";
import { getActiveBin } from "../engine/dlmm.js";
import { getActiveColumnPro } from "../engine/dlmmPro.js";
import { loadPositions, setAlerted, removePosition } from "../store.js";
import { removeAutoCfg } from "../auto-flip.js";
import { getConnection } from "../rpcs.js";
import { sendMessage } from "../telegram.js";
import { log } from "../logger.js";

/**
 * Range alerts for the positions the bot tracks. A tracked position that no longer exists
 * on-chain (closed in the bot, on Meteora, or by a reposition) is dropped from the list
 * before any alert, so a closed position can never keep sending in/out-of-range notices.
 */
// One empty read can be an RPC node that has not seen a fresh deploy yet: a position is only
// dropped after MISSING_CHECKS reads in a row, and it never alerts while it reads as missing.
const MISSING_CHECKS = 2;
const missing = new Map();

export async function checkOutOfRange({ accountExists, activeOf, notify = sendMessage } = {}) {
  const exists = accountExists || (async (addr) => (await getConnection().getAccountInfo(new PublicKey(addr), "confirmed")) !== null);
  for (const p of loadPositions()) {
    try {
      if (!(await exists(p.position))) {
        const n = (missing.get(p.position) || 0) + 1;
        missing.set(p.position, n);
        if (n >= MISSING_CHECKS) {
          missing.delete(p.position);
          removePosition(p.position);
          removeAutoCfg(p.position);
          log("alert", `${p.position.slice(0, 8)} (${p.pool_name}) sudah tidak ada on-chain, dihapus dari pantauan`);
        }
        continue;
      }
      missing.delete(p.position);
      // Pro positions store tick columns as min/max_bin; the active column comes from the Pro pool.
      const ab = activeOf ? await activeOf(p) : p.kind === "pro" ? await getActiveColumnPro({ pool_address: p.pool }) : await getActiveBin({ pool_address: p.pool });
      // A fresh single-sided Pro deploy ends right under the active column: that column still counts as in range.
      const out = ab.binId < p.min_bin || ab.binId > p.max_bin + (p.kind === "pro" ? 1 : 0);
      if (out && !p.alerted) {
        setAlerted(p.position, true);
        await notify(`🔴 OUT OF RANGE: ${p.pool_name}`);
      } else if (!out && p.alerted) {
        setAlerted(p.position, false);
        await notify(`🟢 Kembali in-range: ${p.pool_name}`);
      }
    } catch (e) {
      log("alert_error", `${p.position}: ${e.message}`);
    }
  }
}

