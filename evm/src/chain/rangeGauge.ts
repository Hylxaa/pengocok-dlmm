export type RangeGaugeInput = {
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly currentTick: number;
  readonly width?: number;
};

/**
 * Range bar with the actual boundary prices as labels instead of LOW/HIGH text —
 * `0.0859 ▬▬▬●▬▬ 0.1231`. Takes already-oriented price numbers (not ticks): tick order can
 * be inverted relative to display order (see resolvePriceOrientation), so the caller must
 * pass low/high already normalized (low < high) and current in the same price space.
 */
export function formatPriceRangeBar(params: {
  readonly low: number;
  readonly high: number;
  readonly current: number;
  readonly formatLabel: (n: number) => string;
  readonly width?: number;
}): string {
  const { low, high, current, formatLabel, width = 11 } = params;
  const track = '▬'.repeat(width);
  const lowLabel = formatLabel(low);
  const highLabel = formatLabel(high);

  if (!(high > low) || !Number.isFinite(current)) {
    return `${lowLabel} ${track} ${highLabel}`;
  }
  if (current < low) return `● ${lowLabel} ${track} ${highLabel}`;
  if (current >= high) return `${lowLabel} ${track} ${highLabel} ●`;

  const ratio = (current - low) / (high - low);
  const marker = Math.min(width - 1, Math.max(0, Math.round(ratio * (width - 1))));
  const bar = `${'▬'.repeat(marker)}●${'▬'.repeat(width - marker - 1)}`;
  return `${lowLabel} ${bar} ${highLabel}`;
}

export function formatRangeGauge({
  tickLower,
  tickUpper,
  currentTick,
  width = 18,
}: RangeGaugeInput): string {
  if (
    !Number.isFinite(tickLower) ||
    !Number.isFinite(tickUpper) ||
    !Number.isFinite(currentTick) ||
    tickUpper <= tickLower
  ) {
    return 'Range chart unavailable';
  }

  const track = '─'.repeat(width);
  if (currentTick < tickLower) return `● BELOW · LOW ├${track}┤ HIGH · 🔴 OUT`;
  if (currentTick >= tickUpper) return `LOW ├${track}┤ HIGH · ABOVE ● · 🔴 OUT`;

  const ratio = (currentTick - tickLower) / (tickUpper - tickLower);
  const marker = Math.min(width - 1, Math.max(0, Math.round(ratio * (width - 1))));
  const line = `${'─'.repeat(marker)}●${'─'.repeat(width - marker - 1)}`;
  const percent = Math.min(99, Math.max(0, Math.round(ratio * 100)));
  return `LOW ├${line}┤ HIGH · 🟢 IN ${percent}%`;
}

/**
 * Card bar like the DLMM bot: −100% ━━━●━━ 0%, where 0% is the range edge next to market and
 * −100% the far edge. Out of range above/below pins the dot to that end.
 */
export function formatSideBar(params: {
  readonly low: number;
  readonly high: number;
  readonly current: number;
  readonly width?: number;
}): string {
  const { low, high, current, width = 10 } = params;
  if (!(high > low) || !Number.isFinite(current)) return `−100% ${'━'.repeat(width)} 0%`;
  const ratio = Math.min(1, Math.max(0, (current - low) / (high - low)));
  const at = Math.min(width - 1, Math.max(0, Math.round(ratio * (width - 1))));
  return `−100% ${'━'.repeat(at)}●${'━'.repeat(width - 1 - at)} 0%`;
}

/** "🟢 In-range" or "🔴 Out-of-range · 24.1% above the range". */
export function formatRangeStatus(params: { readonly low: number; readonly high: number; readonly current: number }): string {
  const { low, high, current } = params;
  if (current > high && high > 0) return `🔴 Out-of-range · ${((current / high - 1) * 100).toFixed(1)}% above the range`;
  if (current < low && current > 0) return `🔴 Out-of-range · ${((low / current - 1) * 100).toFixed(1)}% below the range`;
  return '🟢 In-range';
}
