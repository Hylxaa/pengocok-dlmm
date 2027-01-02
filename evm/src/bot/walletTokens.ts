// 🪙 Tokens (EVM): tokens sitting in the wallet worth >= MIN_TOKEN_USD, with Swap all → native /
// → stable. Discovery = Alchemy token balances when the RPC is Alchemy + every token of the bot's
// tracked positions (works on any RPC). Core tokens (native, wrapped, stables) are not listed.
import type { Address } from 'viem';
import { CHAINS, type SupportedChainId } from '../config.js';
import { getHotWalletAddress, getPublicClient } from '../chain/clients.js';
import { erc20Abi } from '../chain/abis.js';
import { getTokenMeta, humanToFloat } from '../chain/tokens.js';
import { getTokenPriceUsd } from '../price/dexscreener.js';
import { listTrackedPositions } from '../db/index.js';
import { escHtml } from './txLinks.js';

export const MIN_TOKEN_USD = 0.3;

export type WalletTokenRow = { address: Address; symbol: string; decimals: number; raw: bigint; amount: number; usd: number };

/** Pure: keep tokens worth >= min USD, skip core addresses, biggest first. */
export function pickEvmTokens(list: WalletTokenRow[], core: Set<string>, min = MIN_TOKEN_USD): WalletTokenRow[] {
  return list
    .filter((t) => !core.has(t.address.toLowerCase()) && t.raw > 0n && Number.isFinite(t.usd) && t.usd >= min)
    .sort((a, b) => b.usd - a.usd);
}

const fmtAmt = (v: number) =>
  v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(2)}K` : v >= 1 ? v.toFixed(2) : v.toPrecision(3);
const usd = (v: number) => `$${Number(v || 0).toFixed(2)}`;

/** Pure: the Tokens screen. */
export function evmTokensText(chain: string, tokens: WalletTokenRow[], min = MIN_TOKEN_USD): string {
  const head = `🪙 <b>Wallet Tokens</b> · ${escHtml(chain)} · min ${usd(min)}`;
  if (!tokens.length) return [head, '────────────', `✨ Wallet clean · no tokens above ${usd(min)}`].join('\n');
  const total = tokens.reduce((a, t) => a + t.usd, 0);
  return [
    head,
    '────────────',
    ...tokens.slice(0, 25).map((t, i) => `${i + 1}. <b>${escHtml(t.symbol)}</b>  ${fmtAmt(t.amount)}  ${usd(t.usd)}`),
    tokens.length > 25 ? `… +${tokens.length - 25} lagi` : null,
    '',
    `Total     <b>${usd(total)}</b>`,
  ]
    .filter((l) => l != null)
    .join('\n');
}

export function coreTokens(chainId: SupportedChainId): Set<string> {
  const c = CHAINS[chainId];
  return new Set(
    [c.wrapped, c.usdg, c.usdt, c.usdc, '0x0000000000000000000000000000000000000000']
      .filter((a): a is Address => !!a)
      .map((a) => a.toLowerCase()),
  );
}

/** Candidate token addresses: Alchemy discovery (when available) + tokens of tracked positions. */
async function candidates(chainId: SupportedChainId): Promise<Address[]> {
  const out = new Map<string, Address>();
  try {
    // Addresses only (Alchemy token balances); balance + price are read below, in parallel.
    const { discoverTokenAddresses } = await import('../chain/tokenBalances.js');
    for (const a of await discoverTokenAddresses(chainId, getHotWalletAddress())) out.set(a.toLowerCase(), a);
  } catch {
    /* no Alchemy: tracked positions only */
  }
  for (const p of listTrackedPositions(chainId, 'all')) {
    for (const a of [p.token0, p.token1]) if (a) out.set(a.toLowerCase(), a as Address);
  }
  return [...out.values()];
}

/** Tokens in the active wallet on `chainId`, priced, >= MIN_TOKEN_USD. */
export async function scanEvmTokens(chainId: SupportedChainId): Promise<WalletTokenRow[]> {
  const core = coreTokens(chainId);
  const owner = getHotWalletAddress();
  const client = getPublicClient(chainId);
  const addrs = (await candidates(chainId)).filter((a) => !core.has(a.toLowerCase()));
  const rows: WalletTokenRow[] = [];
  for (let i = 0; i < addrs.length; i += 24) {
    const part = await Promise.all(
      addrs.slice(i, i + 24).map(async (address): Promise<WalletTokenRow | null> => {
        try {
          const raw = (await client.readContract({ address, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })) as bigint;
          if (raw <= 0n) return null;
          const meta = await getTokenMeta(chainId, address);
          const amount = humanToFloat(raw, meta.decimals);
          const px = (await getTokenPriceUsd(chainId, address)) ?? NaN;
          return { address, symbol: meta.symbol, decimals: meta.decimals, raw, amount, usd: amount * px };
        } catch {
          return null;
        }
      }),
    );
    for (const r of part) if (r) rows.push(r);
  }
  return pickEvmTokens(rows, core);
}
