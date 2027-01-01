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
 * Caption under a close card (same look as the card bots bos uses):
 *   ✅ Ladder ditutup · 3 rung / ✅ Posisi ditutup · #123
 *   ────────────────────
 *   Diterima  238.119499 USDC + 204888.105888 GOOSE
 *   Nilai     $296.76
 *   Tx: tx
 * Lines with unknown values are left out.
 */
export function closeCaption(p: {
  rungs: number;
  tokenId: string;
  received?: string | null;
  valueUsd?: string | null;
  txUrls: Array<string | null | undefined>;
}): string {
  const head = p.rungs > 1 ? `✅ <b>Ladder ditutup</b> · ${p.rungs} rung` : `✅ <b>Posisi ditutup</b> · #${escHtml(p.tokenId)}`;
  return [
    head,
    '────────────────────',
    p.received ? `Diterima  <b>${escHtml(p.received)}</b>` : null,
    p.valueUsd ? `Nilai     <b>${escHtml(p.valueUsd)}</b>` : null,
    txLineHtml([...new Set(p.txUrls.filter(Boolean))]),
  ]
    .filter(Boolean)
    .join('\n');
}
