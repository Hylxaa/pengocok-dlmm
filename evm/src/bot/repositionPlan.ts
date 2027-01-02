// ♻️ Reposition planning (pure, no RPC). Same concept as the Solana side:
// only an out-of-range position, exit fully, reopen next to the current price with what came out.
// Price above the range -> the position holds token1 -> reopen with token1 (below the tick).
// Price below the range -> it holds token0 -> reopen with token0 (above the tick). Nothing is sold.
import { escHtml, txStepsHtml } from './txLinks.js';

export type RepoMember = {
  tickLower: number;
  tickUpper: number;
  currentTick: number;
  token0: string;
  token1: string;
  symbol0: string;
  symbol1: string;
};

export type RepoSide = { held: 'token0' | 'token1'; address: string; symbol: string };

/** What an out-of-range position holds, or null while it is (partly) in range. */
export function repoSide(members: RepoMember[]): RepoSide | null {
  if (!members.length) return null;
  const lo = Math.min(...members.map((m) => m.tickLower));
  const hi = Math.max(...members.map((m) => m.tickUpper));
  const m = members[0]!;
  if (m.currentTick >= hi) return { held: 'token1', address: m.token1, symbol: m.symbol1 };
  if (m.currentTick < lo) return { held: 'token0', address: m.token0, symbol: m.symbol0 };
  return null;
}

/** Tick span of the whole position (ladder = union of every rung). */
export function spanTicks(members: RepoMember[]): number {
  return Math.max(...members.map((m) => m.tickUpper)) - Math.min(...members.map((m) => m.tickLower));
}

/** widthPercent (mint's terms) that rebuilds the same tick span. */
export function widthPercentForSpan(span: number): number {
  // mint rounds ticks UP (ceil) then up to tickSpacing: aim half a tick short so float noise can
  // never push the same span into one extra spacing (that made the new range one column wider)
  return Math.min(99, Math.max(0.1, (1 - Math.pow(1.0001, -Math.max(1, span - 0.5))) * 100));
}

export type RepoChoice = {
  strategy: 'spot' | 'bidask';
  rungs: number;
  /** 'same' = old tick span, else a widthPercent preset */
  width: 'same' | number;
  /** % of what comes out of the old position that goes into the new one */
  pct: number;
};

/** Default = the old position's own shape: ladder -> Bid-Ask with the same rung count, single -> Spot. */
export function defaultRepoChoice(rungCount: number, protocol: 'v3' | 'v4'): RepoChoice {
  const ladder = protocol === 'v4' && rungCount > 1;
  return { strategy: ladder ? 'bidask' : 'spot', rungs: ladder ? rungCount : 5, width: 'same', pct: 100 };
}

const pctText = (v: number) => `${Number(v.toFixed(v >= 10 ? 0 : 1))}%`;

export function repoWidthLabel(choice: RepoChoice, span: number): string {
  return choice.width === 'same' ? `Sama (${pctText(widthPercentForSpan(span))})` : pctText(choice.width);
}
export function repoStrategyLabel(choice: RepoChoice): string {
  return choice.strategy === 'bidask' ? `Bid-Ask · ${choice.rungs} rung` : 'Spot';
}
export function repoAmountLabel(choice: RepoChoice, symbol: string): string {
  return choice.pct >= 100 ? `Semua ${symbol} hasil posisi lama` : `${choice.pct}% ${symbol} hasil posisi lama`;
}

/** Confirm screen (HTML). */
/** Same stamp as the Solana screens, so 🔄 Refresh always shows the time it was read. */
export function updatedAt(now = new Date()): string {
  return `${now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Jakarta', hour12: false })} WIB`;
}

export function repoConfirmText(p: { name: string; tag: string; side: RepoSide; choice: RepoChoice; span: number; title?: string; now?: Date }): string {
  return [
    `${p.title ?? '♻️ <b>Reposition</b>'} · ${escHtml(p.name)} ${escHtml(p.tag)}`,
    '────────────',
    `Out of range · isinya ${escHtml(p.side.symbol)} → reopen mepet harga`,
    `Strategy  <b>${escHtml(repoStrategyLabel(p.choice))}</b>`,
    `Range     <b>${escHtml(repoWidthLabel(p.choice, p.span))}</b>`,
    `Amount    <b>${escHtml(repoAmountLabel(p.choice, p.side.symbol))}</b>`,
    `🕐 <i>${updatedAt(p.now)}</i>`,
  ].join('\n');
}

/** Result (HTML), same look as Solana: title, side, new position, one link per step. */
export function repoResultText(p: { name: string; symbol: string; tag: string; exitTx?: string | null; deployTx?: string | null }): string {
  return [
    `✅ <b>Reposition success</b> · ${escHtml(p.name)}`,
    '────────────',
    `Side      <b>${escHtml(p.symbol)} · next to price</b>`,
    `Position  <b>${escHtml(p.tag)}</b>`,
    txStepsHtml([
      ['exit', p.exitTx],
      ['deploy', p.deployTx],
    ]),
  ]
    .filter((x) => x != null)
    .join('\n');
}

/** Old position closed, new one did not open. */
export function repoHalfDoneText(p: { error: string; exitTx?: string | null }): string {
  return [
    `⚠️ Posisi lama sudah ditutup, tapi posisi baru gagal dibuka: ${escHtml(p.error.slice(0, 300))}`,
    'Aset hasil exit ada di wallet, belum ada posisi baru.',
    txStepsHtml([['exit', p.exitTx]]),
  ]
    .filter((x) => x != null)
    .join('\n');
}
