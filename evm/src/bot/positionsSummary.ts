export type SummaryPosition = {
  readonly label: string;
  readonly rungs: number;
  readonly valueUsd: number;
  readonly depositsUsd: number;
  readonly feesUsd: number;
  readonly inRange: boolean;
  /** % the price sits outside the range; null when in range */
  readonly outOfRangePct?: number | null;
  /** position PnL %, null without a cost basis */
  readonly pnlPct?: number | null;
};

const LABEL_WIDTH = 7;

/** "$300.00", "$-10.00", tiny amounts "$-0.000001" (sign after $, like the reference). */
function money(n: number): string {
  const abs = Math.abs(n);
  if (abs > 0 && abs < 0.01) return `$${Number(n.toFixed(6))}`;
  return `$${n.toFixed(2)}`;
}

function compactMoney(n: number): string {
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}k`;
  return `${sign}$${abs.toFixed(2)}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** "🔴 12.1% CURL · $300.00 -0.0%": out-of-range distance, token, value, PnL %. */
export function positionButtonLabel(position: SummaryPosition): string {
  const dot = position.inRange ? '🟢' : '🔴';
  const out = !position.inRange && position.outOfRangePct != null ? ` ${position.outOfRangePct.toFixed(1)}%` : '';
  const ladder = position.rungs > 1 ? ` 🪜${position.rungs}` : '';
  const pct = position.pnlPct != null ? ` ${position.pnlPct >= 0 ? '+' : ''}${position.pnlPct.toFixed(1)}%` : '';
  return `${dot}${out} ${position.label}${ladder} · ${compactMoney(position.valueUsd)}${pct}`;
}

export function formatPositionsSummary(params: {
  readonly chainName: string;
  readonly updatedAt: string;
  readonly positions: readonly SummaryPosition[];
}): string {
  const { chainName, updatedAt, positions } = params;
  const sum = (pick: (p: SummaryPosition) => number) =>
    positions.reduce((total, p) => total + pick(p), 0);

  const value = sum((p) => p.valueUsd);
  const deposits = sum((p) => p.depositsUsd);
  const fees = sum((p) => p.feesUsd);
  // With no recorded deposits, value+fees-deposits is just the balance — reporting that
  // as PnL would claim the entire position is profit. Unknown is the only honest answer.
  const hasCostBasis = deposits > 1e-6;
  const pnl = value + fees - deposits;
  const pct = hasCostBasis ? `  (${pnl >= 0 ? '+' : ''}${((pnl / deposits) * 100).toFixed(2)}%)` : '';

  const figures = [
    ['Nilai', money(value), ''],
    ['Modal', money(deposits), ''],
    ['Fees', money(fees), ''],
    ['PnL', hasCostBasis ? money(pnl) : '—', pct],
  ] as const;
  // Telegram only aligns columns inside <pre>: labels padded to one width, amounts after.
  const block = figures
    .map(([label, amount, suffix]) => `${label.padEnd(LABEL_WIDTH)}${amount}${suffix}`)
    .join('\n');

  return [
    `${hasCostBasis && pnl < 0 ? '📉' : '📈'} <b>Positions</b> · ${escapeHtml(chainName)}`,
    `${positions.length} posisi`,
    '',
    `<pre>${escapeHtml(block)}</pre>`,
    `Ketuk salah satu untuk detail · ${escapeHtml(updatedAt)}`,
  ].join('\n');
}
