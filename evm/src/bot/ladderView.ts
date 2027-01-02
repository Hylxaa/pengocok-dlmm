// Ladder views shared by the position detail, the reposition confirm and the reposition result.
// Pure functions: every number comes from the caller (live on-chain rungs), nothing is fetched.
import { escHtml, txA } from './txLinks.js';

export type RungView = {
  /** % distance from the current price at the rung edge closest to / furthest from price */
  nearPct: number;
  farPct: number;
  /** USD in the rung now (or planned deposit for a preview) */
  usd: number;
  state: 'filled' | 'partial' | 'waiting';
  tokenId?: string;
  amountText?: string;
  /** market cap band, already formatted (e.g. "1.02M–1.59M") */
  mcap?: string | null;
};

const STATE: Record<RungView['state'], string> = {
  filled: '✅ terisi',
  partial: '🔄 sebagian',
  waiting: '⏳ menunggu',
};

const usd = (v: number) =>
  `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (v: number) => v.toFixed(1);

/** Rung state from how much of its deposit side is still there (0..1 left). */
export function rungState(leftShare: number): RungView['state'] {
  if (leftShare <= 0.02) return 'filled';
  if (leftShare >= 0.98) return 'waiting';
  return 'partial';
}

/** " 1  5.8–38.1%  $35.40  ✅ terisi" lines + the "Terisi 1/3" summary. */
export function rungTable(rungs: RungView[]): { lines: string[]; filled: number; filling: number | null } {
  const lines = rungs.map(
    (r, i) => ` ${i + 1}  ${pct(r.nearPct)}–${pct(r.farPct)}%  ${usd(r.usd)}  ${STATE[r.state]}`,
  );
  const filled = rungs.filter((r) => r.state === 'filled').length;
  const p = rungs.findIndex((r) => r.state === 'partial');
  return { lines, filled, filling: p >= 0 ? p + 1 : null };
}

/**
 * Bar like the friend bot: −47% ▬▬▬●▬▬ 53%. Left number = how far price can fall to the range
 * floor, right = how far it can rise to the ceiling (both from the current price). Out of range
 * pins the dot to that end.
 */
export function rangeBar(p: { low: number; high: number; current: number; width?: number }): string {
  const width = p.width ?? 15;
  if (!(p.high > p.low) || !(p.current > 0)) return `${'▬'.repeat(width)}`;
  const down = (p.low / p.current - 1) * 100;
  const up = (p.high / p.current - 1) * 100;
  const ratio = Math.min(1, Math.max(0, (p.current - p.low) / (p.high - p.low)));
  const at = Math.min(width - 1, Math.max(0, Math.round(ratio * (width - 1))));
  const f = (v: number) => `${v > 0 ? '' : '−'}${Math.abs(Math.round(v))}%`;
  return `${f(down)} ${'▬'.repeat(at)}●${'▬'.repeat(width - 1 - at)} ${f(up)}`;
}

/** Ladder block for the position detail (plain text, the detail message has no parse mode). */
export function ladderDetailBlock(p: { rungs: RungView[]; strategy: string; claimedUsd?: number | null }): string {
  const t = rungTable(p.rungs);
  return [
    ...(p.claimedUsd != null ? [`💰 Fee sudah diklaim: ${usd(p.claimedUsd)}`, ''] : []),
    `🪜 ${p.strategy.toUpperCase()} · ${p.rungs.length} tangga`,
    `Terisi ${t.filled}/${p.rungs.length}${t.filling ? ` · tangga ${t.filling} lagi terisi` : ''}`,
    '',
    ...t.lines,
  ].join('\n');
}

/** Rung rows for the reposition confirm screen: same columns as Confirm mint, with live mcap. */
export function previewRungLines(rungs: RungView[]): string[] {
  return rungs.map(
    (r, i) => ` ${i + 1}  ${pct(r.nearPct)}–${pct(r.farPct)}%  ${r.amountText ?? usd(r.usd)}${r.mcap ? `  ${r.mcap}` : ''}`,
  );
}

/** Result of a ladder reposition, like the friend bot:
 *   ✅ GOOSE · Bid-Ask 3 rung
 *    1  0.9–53.6%  49.615459 USDC  #3414553
 *   Modal  297.692757 USDC ($297.69)
 *   Tx: exit · mint
 */
export function repoLadderResult(p: {
  name: string;
  strategy: string;
  rungs: RungView[];
  received?: string | null;
  feeKept?: string | null;
  modal: string;
  exitTx?: string | null;
  deployTx?: string | null;
}): string {
  const rows = p.rungs.map(
    (r, i) => ` ${i + 1}  ${pct(r.nearPct)}–${pct(r.farPct)}%  ${r.amountText ?? usd(r.usd)}${r.tokenId ? `  #${r.tokenId}` : ''}`,
  );
  const tx = [p.exitTx ? txA(p.exitTx, 'exit') : null, p.deployTx ? txA(p.deployTx, 'mint') : null].filter(Boolean);
  return [
    `✅ <b>Reposition success</b> · ${escHtml(p.name)} · ${escHtml(p.strategy)}`,
    '────────────',
    p.received ? `Diterima  <b>${escHtml(p.received)}</b>` : null,
    p.feeKept ? `Fee       ${escHtml(p.feeKept)} tetap di wallet` : null,
    '',
    ...rows.map(escHtml),
    '',
    `Modal     <b>${escHtml(p.modal)}</b>`,
    tx.length ? `Tx: ${tx.join(' · ')}` : null,
  ]
    .filter((x) => x != null)
    .join('\n');
}
