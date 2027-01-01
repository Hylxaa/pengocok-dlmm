import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

// Ledger rows written before venue tagging existed have no protocol/dex fields. They
// still hold real money, so a venue-filtered read must not silently drop them — that
// zeroes a position's cost basis and makes PnL unreadable.
const tmpRoot = path.join(os.tmpdir(), `unicrit-legacy-ledger-${process.pid}-${Date.now()}`);
fs.mkdirSync(tmpRoot, { recursive: true });
const dbPath = path.join(tmpRoot, 'bot.json');

const LEGACY_V4_TOKEN = '56772';
const TAGGED_V4_TOKEN = '758683';

fs.writeFileSync(
  dbPath,
  JSON.stringify({
    positions: [
      {
        token_id: LEGACY_V4_TOKEN,
        chain_id: 4663,
        pool_address: null,
        token0: '0x01',
        token1: '0x02',
        fee: 3000,
        tick_lower: -100,
        tick_upper: 100,
        status: 'open',
        opened_at: 1,
        closed_at: null,
        protocol: 'v4',
        dex: 'uniswap',
      },
    ],
    ledger: [
      // Legacy: written before protocol/dex tagging shipped.
      {
        id: 1,
        chain_id: 4663,
        token_id: LEGACY_V4_TOKEN,
        kind: 'deposit',
        token_address: null,
        amount_raw: null,
        amount_human: null,
        usd: 281.88,
        tx_hash: null,
        created_at: 1,
      },
      // Modern: explicitly tagged v4.
      {
        id: 2,
        chain_id: 4663,
        token_id: TAGGED_V4_TOKEN,
        kind: 'deposit',
        token_address: null,
        amount_raw: null,
        amount_human: null,
        usd: 404.61,
        tx_hash: null,
        created_at: 2,
        protocol: 'v4',
        dex: 'uniswap',
      },
      // Modern: explicitly tagged Pancake v3 — must stay isolated from v4 reads.
      {
        id: 3,
        chain_id: 4663,
        token_id: TAGGED_V4_TOKEN,
        kind: 'deposit',
        token_address: null,
        amount_raw: null,
        amount_human: null,
        usd: 999,
        tx_hash: null,
        created_at: 3,
        protocol: 'v3',
        dex: 'pancakeswap',
      },
    ],
    nextLedgerId: 4,
    prefs: {},
  }),
);

process.env.DB_PATH = dbPath;
process.env.WALLETS_PATH = path.join(tmpRoot, 'wallets.json');
process.env.TELEGRAM_BOT_TOKEN ??= 'test-token';
process.env.TELEGRAM_USER_IDS ??= '1';
process.env.PRIVATE_KEY ??= `0x${'11'.repeat(32)}`;

const { sumLedger, getLedgerEntries } = await import('../src/db/index.js');

describe('legacy ledger rows (no protocol/dex tag)', () => {
  it('counts an untagged deposit toward a v4 position, not just v3', () => {
    assert.equal(sumLedger(4663, LEGACY_V4_TOKEN, 'deposit', 'v4', 'uniswap'), 281.88);
  });

  it('still counts that untagged deposit under a v3 read — venue is unknown, not v3', () => {
    assert.equal(sumLedger(4663, LEGACY_V4_TOKEN, 'deposit', 'v3', 'uniswap'), 281.88);
  });

  it('returns untagged rows from getLedgerEntries under a v4 filter', () => {
    const rows = getLedgerEntries(4663, LEGACY_V4_TOKEN, 'deposit', 'v4', 'uniswap');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.usd, 281.88);
  });

  it('keeps explicitly tagged venues isolated so v3/v4 token ids cannot collide', () => {
    assert.equal(sumLedger(4663, TAGGED_V4_TOKEN, 'deposit', 'v4', 'uniswap'), 404.61);
    assert.equal(sumLedger(4663, TAGGED_V4_TOKEN, 'deposit', 'v3', 'pancakeswap'), 999);
    assert.equal(sumLedger(4663, TAGGED_V4_TOKEN, 'deposit', 'v3', 'uniswap'), 0);
  });
});
