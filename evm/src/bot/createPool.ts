// 🆕 Create v4 pool panel (EVM): one screen with amount, range, side, pair, fee and init price,
// laid out like the reference bot (amount row, custom, range row, side row, create/refresh,
// edit row, cancel). Range presets and wording follow the normal Pulse deploy panel:
// quote side = -X% below the price, token side = +X% above, double = ±X% around it.
// Everything here is pure (keyboard, labels, tick/price math), so it is unit tested.

export type CreateSide = 'quote' | 'token' | 'double';

export type Btn = { text: string; cb: string };

const mark = (on: boolean, label: string) => (on ? `✓ ${label}` : label);

/** "-50%" / "+50%" / "±50%", 100 = "Max -100%" / "∞" / "Full range". */
export function createRangeLabel(side: CreateSide, pick: number): string {
  if (pick >= 100) return side === 'quote' ? 'Max -100%' : side === 'token' ? '∞' : 'Full range';
  return side === 'quote' ? `-${pick}%` : side === 'token' ? `+${pick}%` : `±${pick}%`;
}

export type CreatePanelState = {
  side: CreateSide;
  quoteSym: string;
  tokenSym: string;
  /** wallet holds the token: unlocks Token side / Double */
  hasToken: boolean;
  amountPresets: readonly number[];
  sizeMode: 'fixed' | 'percent';
  fixedAmount: number;
  balancePercent: number;
  rangePresets: readonly number[];
  rangePick: number;
};

export const CREATE_TOKEN_PCT = [25, 50, 75, 100] as const;

/** Inline keyboard rows, same order as the reference panel. */
export function createPanelRows(st: CreatePanelState): Btn[][] {
  const rows: Btn[][] = [];
  // 1 · amount presets
  if (st.side === 'quote') {
    rows.push(
      st.amountPresets.map((a) => ({
        text: mark(st.sizeMode === 'fixed' && st.fixedAmount === a, `${a} ${st.quoteSym}`),
        cb: `cv4:amt:${a}`,
      })),
    );
  } else {
    rows.push(
      CREATE_TOKEN_PCT.map((p) => ({ text: mark(st.sizeMode === 'percent' && st.balancePercent === p, `${p}%`), cb: `cv4:pct:${p}` })),
    );
  }
  // 2 · custom amount
  const custom =
    st.sizeMode === 'fixed' && (st.side !== 'quote' || !st.amountPresets.includes(st.fixedAmount));
  rows.push([{ text: custom ? `✓ ✏️ ${st.fixedAmount}` : '✏️ Custom amount', cb: 'cv4:amt:custom' }]);
  // 3 · range presets, then the open ends like the Pulse deploy panel: Max -100% (to the price
  // floor) and ∞ (to the price ceiling). Double uses Full range instead.
  const ends: Btn[] =
    st.side === 'double'
      ? [{ text: mark(st.rangePick >= 100, 'Full range'), cb: 'cv4:rng:100' }]
      : [
          { text: mark(st.side === 'quote' && st.rangePick >= 100, 'Max -100%'), cb: 'cv4:rng:max' },
          { text: mark(st.side === 'token' && st.rangePick >= 100, '∞'), cb: 'cv4:rng:inf' },
        ];
  rows.push([
    ...st.rangePresets.map((r) => ({ text: mark(st.rangePick === r, createRangeLabel(st.side, r)), cb: `cv4:rng:${r}` })),
    ...ends,
  ]);
  // 4 · side
  const sides: Btn[] = [{ text: mark(st.side === 'quote', `${st.quoteSym} side`), cb: 'cv4:side:quote' }];
  if (st.hasToken) {
    sides.push({ text: mark(st.side === 'token', `${st.tokenSym} side`), cb: 'cv4:side:token' });
    sides.push({ text: mark(st.side === 'double', 'Double'), cb: 'cv4:side:double' });
  }
  rows.push(sides);
  // 5 · create + refresh
  const what = st.side === 'quote' ? st.quoteSym : st.side === 'token' ? st.tokenSym : `${st.tokenSym} + ${st.quoteSym}`;
  rows.push([
    { text: `✅ Create pool + mint (${what})`, cb: 'createv4:go' },
    { text: '🔄 Refresh', cb: 'cv4:refresh' },
  ]);
  // 6 · edit row
  rows.push([
    { text: '✏️ Range', cb: 'cv4:rng:custom' },
    { text: '✏️ Init price', cb: 'cv4:init' },
    { text: '💱 Change fee', cb: 'createv4:feepick' },
    { text: '🔁 Pair with…', cb: 'cv4:pair' },
  ]);
  // 7 · cancel
  rows.push([{ text: '❌ Cancel', cb: 'createv4:cancel' }]);
  return rows;
}

const LN_TICK = Math.log(1.0001);

/** Raw token1/token0 price -> human "quote per 1 meme". */
export function quotePerMemeAtTick(tick: number, memeIs0: boolean, dMeme: number, dQuote: number): number {
  const raw = Math.pow(1.0001, tick); // token1 per token0, raw units
  // human token1/token0 = raw * 10^(d0 - d1)
  const human = memeIs0 ? raw * 10 ** (dMeme - dQuote) : raw * 10 ** (dQuote - dMeme);
  return memeIs0 ? human : 1 / human;
}

/** Inverse of quotePerMemeAtTick: tick of a "quote per meme" price (floored, like the pool). */
export function tickForQuotePerMeme(price: number, memeIs0: boolean, dMeme: number, dQuote: number): number {
  if (!(price > 0) || !Number.isFinite(price)) throw new Error('Invalid price');
  const human = memeIs0 ? price : 1 / price; // token1 per token0
  const raw = memeIs0 ? human * 10 ** (dQuote - dMeme) : human * 10 ** (dMeme - dQuote);
  return Math.floor(Math.log(raw) / LN_TICK);
}

/**
 * Quote (raw units) a double-sided position needs for `memeRaw` of the token at `tick`,
 * range [lo, hi] (standard concentrated-liquidity amounts, float: preview only).
 */
export function doubleQuoteNeedRaw(memeRaw: number, tick: number, lo: number, hi: number, memeIs0: boolean): number {
  const sp = Math.pow(1.0001, tick / 2);
  const sa = Math.pow(1.0001, lo / 2);
  const sb = Math.pow(1.0001, hi / 2);
  if (!(sa < sp && sp < sb)) return 0;
  if (memeIs0) {
    const L = (memeRaw * sp * sb) / (sb - sp);
    return L * (sp - sa);
  }
  const L = memeRaw / (sp - sa);
  return (L * (sb - sp)) / (sp * sb);
}

/** Init price input: "0.000147" (quote per token) or "-2%" / "+3%" vs market. */
export function parseInitPriceInput(text: string): { price: number } | { pct: number } | null {
  const t = text.trim().replace(/,/g, '.').replace(/\s+/g, '');
  const pct = t.match(/^([+-]?\d+(?:\.\d+)?)%$/);
  if (pct) {
    const v = Number(pct[1]);
    return Number.isFinite(v) && v > -90 && v < 900 ? { pct: v } : null;
  }
  if (!/^\d*\.?\d+(?:e-?\d+)?$/i.test(t)) return null;
  const v = Number(t);
  return Number.isFinite(v) && v > 0 ? { price: v } : null;
}

/** Default init offset vs market: quote side buys below (-1%), token side sells above (+1%). */
export function defaultInitPct(side: CreateSide): number {
  return side === 'quote' ? -1 : side === 'token' ? 1 : 0;
}

/** "1% below market" / "2% above market" / "at market" / "custom". */
export function initOffsetLabel(initPrice: number, market: number | null): string {
  if (!market || !(market > 0)) return 'custom';
  const d = (initPrice / market - 1) * 100;
  if (Math.abs(d) < 0.05) return 'at market';
  const n = Math.abs(d) >= 10 ? d.toFixed(0) : String(Number(Math.abs(d).toFixed(2)));
  return d < 0 ? `${Math.abs(Number(n))}% below market` : `${Number(n)}% above market`;
}

export type PanelView = {
  memeSym: string;
  quoteSym: string;
  feeLabel: string;
  spacing: number;
  exists: boolean;
  market: number | null;
  initPrice: number | null;
  initLabel: string;
  mcap: { market: number | null; init: number | null; lo: number | null; hi: number | null };
  side: CreateSide;
  rangePick: number;
  lowPrice: number | null;
  highPrice: number | null;
  depositLine: string;
  hasToken: boolean;
  notes: string[];
  time: string;
};

/** Panel text (plain). `px` / `mc` format a price / an mcap. */
export function createPanelText(v: PanelView, px: (n: number) => string, mc: (n: number) => string): string {
  const mcap = (n: number | null) => (n != null ? ` · mcap ${mc(n)}` : '');
  const lines = [
    '🆕 Create Uniswap v4 pool + mint',
    `Pair: ${v.memeSym}/${v.quoteSym}`,
    `Fee ${v.feeLabel} · spacing ${v.spacing} · no hooks`,
    v.market != null ? `Market: ${px(v.market)} ${v.quoteSym}${mcap(v.mcap.market)}` : 'Market: no price yet',
    v.exists
      ? `ℹ️ Pool already live · mints at the live price ${v.initPrice != null ? px(v.initPrice) : '?'} ${v.quoteSym}`
      : v.initPrice != null
        ? `Init price: ${px(v.initPrice)} (${v.initLabel})${mcap(v.mcap.init)}`
        : 'Init price: not set',
  ];
  if (v.lowPrice != null && v.highPrice != null) {
    const m = v.mcap.lo != null && v.mcap.hi != null ? ` · mcap ${mc(v.mcap.lo)}–${mc(v.mcap.hi)}` : '';
    lines.push(`Range ${createRangeLabel(v.side, v.rangePick)}: ${px(v.lowPrice)}–${px(v.highPrice)} ${v.quoteSym}${m}`);
  }
  lines.push(
    v.side === 'quote'
      ? `Side: ${v.quoteSym} only · below the price`
      : v.side === 'token'
        ? `Side: ${v.memeSym} only · above the price`
        : `Side: Double · ${v.memeSym} + ${v.quoteSym} around the price`,
  );
  lines.push(`Deposit: ${v.depositLine}`);
  if (!v.hasToken) lines.push(`💡 ${v.memeSym} side / Double need ${v.memeSym} in the wallet.`);
  for (const n of v.notes) lines.push(`⚠️ ${n}`);
  if (!v.exists) lines.push('⚠️ New empty pool · you set the first price, use at your own risk.');
  lines.push(`⏱️ ${v.time} WIB · tap 🔄 Refresh if price moved`);
  return lines.join('\n');
}

/** "200 USDC ($200.00)" / "1.2M HYDRA (100% · $180.00)" / "1.2M HYDRA + 150 USDC (~$330.00)". */
export function depositLineText(o: {
  side: CreateSide;
  memeSym: string;
  quoteSym: string;
  meme: string;
  quote: string;
  memeUsd: number;
  quoteUsd: number;
  pct: number | null;
  usd: (n: number) => string;
}): string {
  if (o.side === 'quote') return `${o.quote} ${o.quoteSym}${o.quoteUsd > 0 ? ` (${o.usd(o.quoteUsd)})` : ''}`;
  const pct = o.pct != null ? `${o.pct}% · ` : '';
  if (o.side === 'token') return `${o.meme} ${o.memeSym} (${pct}${o.memeUsd > 0 ? o.usd(o.memeUsd) : 'no price'})`;
  const total = o.memeUsd + o.quoteUsd;
  return `${o.meme} ${o.memeSym} + ${o.quote} ${o.quoteSym}${total > 0 ? ` (~${o.usd(total)})` : ''}`;
}
