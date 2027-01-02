// Pulse LP: the EVM engine running inside the same process as the Solana engine.
// The Solana side owns getUpdates (telegram.js) and hands EVM updates to handleUpdate() here.
// EVM buttons carry the "e:" prefix so both engines can keep their own callback names
// (set:, wal:, pos:, flip: exist on both sides); the prefix is added on the way out and
// stripped on the way in (hub.ts), so no handler in bot.ts changes.
import type { Update } from 'grammy/types';
import { getDb } from './db/index.js';
import { listWallets, getActiveWallet } from './wallet/keys.js';
import { createBot, stopLiveListSessions } from './bot/bot.js';
import { startTpslWatcher, stopTpslWatcher } from './bot/tpslWatcher.js';
import { startVolumeAlertWatcher, stopVolumeAlertWatcher } from './bot/volumeAlertWatcher.js';
import { stopLiveRangeSessions } from './bot/liveRange.js';
import { installHubTransformer, unprefixUpdate } from './hub.js';

export type EvmEngine = {
  username: string;
  /** Queue an update; returns at once. Updates run one at a time in arrival order. */
  handleUpdate: (update: Update) => void;
  /** Updates queued or still running (🔄 Restart waits for 0). */
  pending: () => number;
  stop: () => void;
};

export async function startEmbedded(): Promise<EvmEngine> {
  getDb();
  const active = getActiveWallet();
  console.log(`[evm] wallets: ${listWallets().length} · active: ${active.label} (${active.address})`);

  const bot = createBot();
  installHubTransformer(bot);
  await bot.init();
  startTpslWatcher(bot);
  startVolumeAlertWatcher(bot);

  let lane: Promise<unknown> = Promise.resolve();
  let inFlight = 0;
  const handleUpdate = (update: Update) => {
    const u = unprefixUpdate(update);
    inFlight += 1;
    lane = lane
      .then(() => bot.handleUpdate(u))
      .catch((e) => console.error('[evm] handler error', e?.error ?? e))
      .finally(() => { inFlight -= 1; });
  };
  const stop = () => {
    stopTpslWatcher();
    stopLiveRangeSessions();
    stopLiveListSessions();
    stopVolumeAlertWatcher();
  };
  console.log(`[evm] engine online in-process (@${bot.botInfo.username})`);
  return { username: bot.botInfo.username, handleUpdate, pending: () => inFlight, stop };
}
