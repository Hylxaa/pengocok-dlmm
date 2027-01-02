// 🔄 Restart bot (Home menu, Solana + EVM): a fresh process when the bot feels slow.
// The process exits after the restart tap is confirmed; systemd (Restart=always) starts it
// again. Positions, wallets and settings live on disk, so nothing is lost.

/** Shown only when systemd runs the bot (INVOCATION_ID is set), so the process comes back. */
export const canRestart = (env = process.env) => Boolean(env.INVOCATION_ID);

/** Pure: restart confirm / busy screens. `back` = menu of the chain the user came from. */
export function restartScreen({ busy = 0, back = "menu" } = {}) {
  if (busy > 0) {
    return {
      text: "⏳ Restart on hold\n────────────\nA transaction is still running · try again once it is done.",
      buttons: [[{ text: "🔄 Try again", callback_data: "hub:rst" }, { text: "⬅️ Menu", callback_data: back }]],
    };
  }
  return {
    text: "🔄 Restart bot\n────────────\nFresh start for Solana + EVM · back in ~15s\nPositions, wallets and settings stay as they are.",
    buttons: [[{ text: "✅ Restart", callback_data: "hub:rst:go" }, { text: "⬅️ Menu", callback_data: back }]],
  };
}
