# ⚡ Pulse LP

Satu bot Telegram **manual** buat liquidity providing di dua dunia:

- **◎ Solana**: [Meteora](https://app.meteora.ag/) **DLMM** dan **DLMM Pro**
- **⟠ EVM**: **Uniswap v3 / v4** (+ PancakeSwap v3 di BSC) di **Robinhood Chain, Base, BSC, Ethereum**

Satu bot, satu proses, satu `.env`. Lo yang pencet tombol, bot yang eksekusi on-chain. Pindah chain cukup tap `◎ SOL` / `⟠ EVM` di keyboard bawah, atau paste CA: alamat `0x…` otomatis ke EVM, mint base58 otomatis ke Solana.

Berbasis [DLMM-manual-byPureXBT](https://github.com/itsmepure/DLMM-manual-byPureXBT) (Solana) dan Unicrit (EVM, MIT, lihat `evm/LICENSE`).

[Peta kode dan tes regresi Solana](docs/CODEMAP.md)

## Fitur

**◎ Solana (DLMM + DLMM Pro)**

| Fitur | Keterangan |
|---|---|
| 🚀 **Deploy** | Paste mint, pilih pool, atur strategi / amount / range di satu panel. **⚙️ Preset amount & range** mengubah tombol cepat. **Wave** khusus Pro. |
| 📊 **Positions** | DLMM biasa + DLMM Pro: nilai, PnL, fee, range bar, status in/out-range. |
| 💸 **Claim / Claim & Sell** | Claim fee, atau claim lalu jual hasil claim aja ke SOL. |
| 🚪 **Exit / Exit & Sell** | Remove 100% + claim + close, opsional jual token posisi ke SOL via Jupiter. |
| 🔄 **Flip + 🤖 Auto flip** | Tarik satu sisi, add lagi di range yang sama. Auto tiap harga turun N bin dari flip terakhir. |
| 🖼️ **PnL Card** | Kartu PnL + chart harga asli, background Win / Lose bisa diganti dari ⚙️ Settings. |
| 📕 **Close di luar bot** | Posisi ditutup lewat web Meteora → notif Telegram. |
| 🔔 **Alert out-of-range** | Notif aja, gak ada auto-close. |

**⟠ EVM (Uniswap v3 / v4)**

| Fitur | Keterangan |
|---|---|
| 🚀 **Deploy** | Paste CA token / pool, chain dideteksi otomatis. Spot atau Bid-Ask ladder, single side atau double side. |
| ⚠️ **Review price risk** | Peringatan kalau range / harga pool jauh dari DexScreener sebelum mint. |
| 📊 **Positions** | Posisi v3 / v4, range gauge, PnL, close satu tap (ladder sekali tx). |
| 🧠 **Smart close** | Token yang gak bisa ditarik dari pool: leg ETH / stable tetap diselamatkan. |
| 🔄 **Swap · 🌉 Bridge · 💰 Balance** | Swap native ↔ stable / CA, bridge antar chain, saldo semua chain. |
| 🎯 **TP / SL · 🔔 Volume alert** | Opsional, default OFF. |

**Dua sisi**: 👛 multi-wallet dan 🌐 RPC rolling (sampai 10 RPC per chain, yang limit / error diistirahatkan 30 detik). Di EVM, RPC public otomatis jadi backup kalau semua RPC pribadi limit.

## Setup

Butuh **Node.js ≥ 20**.

```bash
git clone https://github.com/Hylxaa/pulse-lp.git
cd pulse-lp
npm install            # postinstall menjalankan patch ESM @meteora-ag/dlmm (wajib)
cp .env.example .env   # Windows: copy .env.example .env
```

Isi `.env`, yang wajib cuma 2 baris:

| Variabel | Wajib | Keterangan |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | ✅ | Buat bot di [@BotFather](https://t.me/BotFather) |
| `TELEGRAM_CHAT_ID` | ✅ | Chat id lo ([@userinfobot](https://t.me/userinfobot)). Bot **cuma** merespons chat ini. |
| `TELEGRAM_ALLOWED_USER_IDS` | opsional | Buat grup: user id yang boleh pakai bot (pisah koma) |
| `HELIUS_API_KEY` | opsional | Balance Solana lengkap |
| `JUPITER_API_KEY` | opsional | API key Jupiter buat swap |
| `DRY_RUN` | opsional | `true` = simulasi Solana, gak ada transaksi dikirim |
| `EVM` | opsional | `off` = cuma Solana |
| `STORE_DIR` | opsional | Folder data (wallet, RPC, posisi, setting). Kosong = folder bot. |

## Menjalankan

```bash
npm start
```

Lalu di Telegram:

1. Kirim `/start`, pilih **◎ Solana** atau **🔷 EVM**.
2. **🌐 RPC → ➕ Add**: kirim URL RPC (`https://...`) atau API key (Helius buat Solana, Alchemy buat EVM). Bot ngecek dulu sebelum nyimpen, pesannya langsung dihapus dari chat.
3. **👛 Wallet**: Solana pakai secret key base58, EVM pakai private key `0x…`. Pesan berisi key langsung dihapus.
4. Beres. Paste CA buat deploy, atau buka 📊 Positions.

Tanpa RPC EVM, bot tetap jalan pakai RPC public (lebih lambat, gampang limit). Tambah Alchemy key lewat 🌐 RPC biar lancar.

Jalan 24/7: `pm2 start bot.js --name pulse-lp` (atau systemd).

```bash
npm test          # semua unit test (Solana + EVM)
npm run typecheck # cek TypeScript EVM
npm run smoke     # read-only: cek pool + active bin Solana dari mainnet
```

## Keamanan

- Wallet dan RPC disimpan di `STORE_DIR` (Solana) dan `STORE_DIR/evm-data` (EVM), permission 0600, **gak pernah** di repo. Semua file data ada di `.gitignore`.
- **Jangan pernah commit `.env` atau folder data.**
- Bot ngabaikan semua chat selain `TELEGRAM_CHAT_ID`.
- Setiap aksi on-chain lewat tombol konfirmasi.

## Disclaimer

LP berisiko: impermanent loss, token dump, posisi out-of-range, token yang gak bisa dijual. Pakai dana yang siap lo pertaruhkan. Software disediakan as-is tanpa jaminan. DYOR.
