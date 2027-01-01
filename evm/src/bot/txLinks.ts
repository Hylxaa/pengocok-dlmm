// Short tx links for result messages (HTML parse mode): "Tx: tx" / "Tx: tx 1 · tx 2"
// instead of full explorer URLs, same as the Solana side.

export function escHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** One explorer URL as a short HTML link. */
export function txA(url: string, label = 'tx'): string {
  return `<a href="${escHtml(url)}">${escHtml(label)}</a>`;
}

/** Every tx of an action on one line. null when there is none. */
export function txLineHtml(urls: Array<string | null | undefined>): string | null {
  const list = urls.filter((u): u is string => Boolean(u));
  if (!list.length) return null;
  return `Tx: ${list.length === 1 ? txA(list[0]!) : list.map((u, i) => txA(u, `tx ${i + 1}`)).join(' · ')}`;
}

/**
 * One tidy tx line, one short link per step: [["exit", url], ["swap", url]] -> "Tx: exit · swap".
 * Several txs of the same label get numbered ("swap 1 · swap 2").
 */
export function txStepsHtml(steps: Array<[string, string | null | undefined]>): string | null {
  const list = steps.filter((s): s is [string, string] => Boolean(s[1]));
  if (!list.length) return null;
  const count = new Map<string, number>();
  for (const [l] of list) count.set(l, (count.get(l) ?? 0) + 1);
  const seen = new Map<string, number>();
  const parts = list.map(([l, u]) => {
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return txA(u, (count.get(l) ?? 0) > 1 ? `${l} ${n}` : l);
  });
  return `Tx: ${parts.join(' · ')}`;
}

/**
 * Caption under a close card (same look as the card bots bos uses):
 *   ✅ Ladder ditutup · 3 rung / ✅ Posisi ditutup · #123      (close only)
 *   ✅ Close & Zap → ETH · 3 rung                              (zapout to ETH / stable)
 *   ────────────
 *   Diterima  238.119499 USDC + 204888.105888 GOOSE
 *   Nilai     $296.76
 *   Sold      NEWEDEN → ETH            (when zapout ran)
 *   Tx: exit · swap                    (one short link per step; "Tx: tx" without zapout)
 * Lines with unknown values are left out.
 */
export function closeCaption(p: {
  rungs: number;
  tokenId: string;
  received?: string | null;
  valueUsd?: string | null;
  txUrls: Array<string | null | undefined>;
  sold?: string[];
  swapTxs?: string[];
  notes?: string[];
  /** zapout target (ETH / USDC / USDG...) when the close swapped the tokens; null = close only */
  zapTo?: string | null;
}): string {
  const what = p.rungs > 1 ? `${p.rungs} rung` : `#${escHtml(p.tokenId)}`;
  const head = p.zapTo
    ? `✅ <b>Close &amp; Zap → ${escHtml(p.zapTo)}</b> · ${what}`
    : p.rungs > 1
      ? `✅ <b>Ladder ditutup</b> · ${what}`
      : `✅ <b>Posisi ditutup</b> · ${what}`;
  return [
    head,
    '────────────',
    p.received ? `Diterima  <b>${escHtml(p.received)}</b>` : null,
    p.valueUsd ? `Nilai     <b>${escHtml(p.valueUsd)}</b>` : null,
    p.sold?.length ? `Sold      <b>${escHtml(p.sold.join(', '))}</b>` : null,
    ...(p.notes ?? []).map((n) => `⚠️ ${escHtml(n)}`),
    p.swapTxs?.length
      ? txStepsHtml([
          ['exit', p.txUrls.filter(Boolean).at(-1)],
          ...p.swapTxs.map((u): [string, string] => ['swap', u]),
        ])
      : txLineHtml([...new Set(p.txUrls.filter(Boolean))]),
  ]
    .filter(Boolean)
    .join('\n');
}
