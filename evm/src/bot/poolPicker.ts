import { InlineKeyboard } from 'grammy';
import type { ListedPool } from '../chain/pools.js';

const ZERO = '0x0000000000000000000000000000000000000000';
/** Uniswap v4 dynamic-fee flag (0x800000): the hook sets the fee per swap. */
export const DYNAMIC_FEE_FLAG = 0x800000;

export function formatFeeLabel(fee: number | null | undefined): string {
  if (fee == null) return '?';
  if (fee === DYNAMIC_FEE_FLAG) return 'dynamic';
  return `${(fee / 10000).toFixed(2)}%`;
}

/** "1s" / "58m" / "3.2j" (jam) / "4.1h" (hari) since the last swap. */
export function formatAgo(sec: number): string {
  if (sec < 60) return `${Math.max(1, Math.round(sec))}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)}j`;
  return `${(sec / 86400).toFixed(1)}h`;
}

/** 🟢 swap in the last minute · 🟡 last hour · 🟠 older · ⚪ no swap seen */
export function activityDot(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return '⚪';
  if (sec < 60) return '🟢';
  if (sec < 3600) return '🟡';
  return '🟠';
}

export function isHooked(p: Pick<ListedPool, 'poolKey'>): boolean {
  return !!p.poolKey && p.poolKey.hooks.toLowerCase() !== ZERO;
}

export function poolButtonLabel(p: ListedPool, nowSec = Date.now() / 1000): string {
  const tvl = p.tvlUsd >= 1000 ? `$${(p.tvlUsd / 1000).toFixed(1)}k` : `$${p.tvlUsd.toFixed(0)}`;
  const ver = p.protocol === 'v4' ? 'v4' : p.dex === 'pancakeswap' ? 'PCS' : 'UNI';
  const ago = p.lastSwapAt != null ? nowSec - p.lastSwapAt : null;
  const when = ago != null ? `${formatAgo(ago)} ` : '';
  return `${activityDot(ago)} ${when}${p.otherSymbol} · ${tvl} · ${formatFeeLabel(p.fee)} · ${ver}${isHooked(p) ? ' 🪝' : ''}`;
}

export function poolPickerKeyboard(pools: readonly ListedPool[]): InlineKeyboard {
  const kb = new InlineKeyboard();
  const now = Date.now() / 1000;
  pools.forEach((p, i) => {
    kb.text(poolButtonLabel(p, now), `pool:${i}`).row();
  });
  kb.text('🆕 Create new v4 pool…', 'createv4:preview').row();
  return kb;
}
