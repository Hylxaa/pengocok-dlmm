import {
  createPublicClient,
  createWalletClient,
  custom,
  http,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from 'viem';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { base, bsc, mainnet } from 'viem/chains';
import { config, type SupportedChainId, CHAINS } from '../config.js';
import { makePoolRequest } from './rpcPool.js';
import {
  getActiveWallet,
  getWalletById,
  onActiveWalletChange,
  type StoredWallet,
} from '../wallet/keys.js';

export const robinhood = {
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: {
    default: { http: [CHAINS[4663].defaultRpc] },
  },
  blockExplorers: {
    default: { name: 'Blockscout', url: CHAINS[4663].explorer },
  },
  // Present on-chain; required so viem client.multicall() works (speeds up /list)
  contracts: {
    multicall3: {
      address: '0xcA11bde05977b3631167028862bE2a173976CA11',
      blockCreated: 0,
    },
  },
} as const satisfies Chain;

const chainMap: Record<SupportedChainId, Chain> = {
  4663: robinhood,
  56: bsc,
  8453: base,
  1: mainnet,
};

/**
 * Receipt / allowance polling per chain. viem's default comes from chain.blockTime and falls
 * back to 4 s when it is missing (Robinhood), which made every approve + swap wait 4 s for a
 * tx that was mined in ~0.1 s.
 */
export const POLL_MS: Record<SupportedChainId, number> = { 4663: 250, 8453: 500, 56: 400, 1: 2_000 };

type AppPublicClient = PublicClient<Transport, Chain>;
type AppWalletClient = WalletClient<Transport, Chain, Account>;

const publicClients = new Map<SupportedChainId, AppPublicClient>();
/** key = `${chainId}:${walletId}` */
const walletClients = new Map<string, AppWalletClient>();
const accountCache = new Map<string, Account>();

const RPC_TIMEOUT_MS = 12_000;

function rpcTransport(chainId: SupportedChainId): Transport {
  // Pool from rpcPool.ts: saved + private .env RPCs in rotation, public RPCs as backup,
  // limited / dead RPCs skipped for 30 s. Retries happen inside the pool, not in viem.
  return custom({ request: makePoolRequest(chainId) }, { retryCount: 0, key: `pool-${chainId}`, name: 'RPC pool' });
}

/**
 * Transport for SENDING tx. If a private MEV-protected endpoint is set
 * (SEND_RPC_<chain>), use it alone with NO fallback — falling back to a public
 * RPC would leak the tx to the mempool and defeat sandwich protection.
 */
function sendTransport(chainId: SupportedChainId): Transport {
  const priv = config.sendRpc[chainId];
  if (priv) return http(priv, { timeout: RPC_TIMEOUT_MS, retryCount: 1, retryDelay: 500 });
  return rpcTransport(chainId);
}

function accountForWallet(w: StoredWallet): Account {
  let acc = accountCache.get(w.id);
  if (!acc) {
    // nonceManager serializes + auto-increments nonces per account instead of
    // re-fetching from the RPC on every tx, which can race and submit a stale
    // (too-low) nonce when two sends happen close together.
    acc = privateKeyToAccount(w.privateKey, { nonceManager });
    accountCache.set(w.id, acc);
  }
  return acc;
}

/** Drop cached wallet clients (call after active wallet switch). */
export function invalidateWalletClients(): void {
  walletClients.clear();
  // Keep accountCache — keys unchanged; active id changes only.
}

onActiveWalletChange(() => {
  invalidateWalletClients();
});

export function getPublicClient(chainId: SupportedChainId): AppPublicClient {
  let c = publicClients.get(chainId);
  if (!c) {
    c = createPublicClient({
      chain: chainMap[chainId],
      transport: rpcTransport(chainId),
      pollingInterval: POLL_MS[chainId],
    });
    publicClients.set(chainId, c);
  }
  return c;
}

/**
 * Wallet client for a specific stored wallet, or the active wallet if omitted.
 * Used for transfers from a non-active source wallet.
 */
export function getWalletClient(
  chainId: SupportedChainId,
  walletId?: string,
): AppWalletClient {
  const w = walletId ? getWalletById(walletId) : getActiveWallet();
  if (!w) throw new Error(walletId ? `Wallet not found: ${walletId}` : 'No active wallet');
  const key = `${chainId}:${w.id}`;
  let c = walletClients.get(key);
  if (!c) {
    c = createWalletClient({
      account: accountForWallet(w),
      chain: chainMap[chainId],
      transport: sendTransport(chainId),
      pollingInterval: POLL_MS[chainId],
    });
    walletClients.set(key, c);
  }
  return c;
}

export function getHotWalletAddress(walletId?: string): Address {
  if (walletId) {
    const w = getWalletById(walletId);
    if (!w) throw new Error(`Wallet not found: ${walletId}`);
    return w.address;
  }
  return getActiveWallet().address;
}

export function getAccount(walletId?: string): Account {
  const w = walletId ? getWalletById(walletId) : getActiveWallet();
  if (!w) throw new Error(walletId ? `Wallet not found: ${walletId}` : 'No active wallet');
  return accountForWallet(w);
}

export type { Hex };
