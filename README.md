# Pengocok DLMM

Bot Telegram **manual** untuk liquidity providing di [Meteora](https://app.meteora.ag/) **DLMM** dan **DLMM Pro** (Solana). Anda yang menekan tombolnya, bot yang mengeksekusi on-chain.

Berbasis [DLMM-manual-byPureXBT](https://github.com/itsmepure/DLMM-manual-byPureXBT), ditambah multi-wallet, RPC rolling, DLMM Pro, flip / auto flip, PnL card dengan chart asli, notif close di luar bot, dan claim & sell.

[Peta kode dan tes regresi](docs/CODEMAP.md): cari file dari fitur, telusuri jalur transaksi, dan lihat risiko yang belum tertutup tes.

## Fitur

| Fitur | Keterangan |
|---|---|
| 🚀 **Deploy** | Paste mint, pilih pool dan atur strategi, amount, serta range di satu panel. **⚙️ Preset amount & range** mengubah tombol cepat. **Wave** tersedia khusus Pro. Deploy memakai SOL satu sisi. |
| 📊 **Positions** | DLMM biasa + DLMM Pro: nilai, PnL, fee, range bar, status in/out-range (untuk Pro dalam % harga). |
| 💸 **Claim / Claim & Sell** | Claim fee, atau claim lalu jual hasil claim saja ke SOL (token lain di wallet tidak disentuh). |
| 🚪 **Exit / Exit & Sell** | Remove 100% + claim + close, opsional jual token posisi ke SOL via Jupiter. |
| 🔄 **Withdraw & Add (Flip)** | Tarik satu sisi (token / SOL), tambah lagi di range yang sama dengan strategi pilihan. DLMM Pro: range dipotong di kolom aktif. |
| 🤖 **Auto flip** | Flip otomatis tiap harga turun N bin dari flip terakhir. Harga naik tidak pernah memicu flip. |
| 🖼️ **PnL Card** | Kartu bergambar: PnL, deposit, fee, durasi, strategi, bins + chart harga asli (candle, band range posisi, entry/exit). |
| 🎨 **Background card** | Background terpisah untuk Win dan Lose, upload dari ⚙️ Settings. Auto kirim card saat exit bisa ON/OFF. |
| 📕 **Close di luar bot** | Posisi ditutup lewat web Meteora → notif Telegram + dihapus dari daftar pantau. |
| 👛 **Multi-wallet** | Import banyak wallet dari Telegram, pilih yang aktif. |
| 🌐 **RPC rolling** | Simpan sampai 10 RPC; request digilir, RPC yang error / 429 diistirahatkan 30 detik. |
| 🔔 **Alert out-of-range** | Notifikasi saat posisi keluar range. Hanya notifikasi, tidak ada auto-close. |

## Setup

Butuh **Node.js ≥ 18**.

```bash
git clone https://github.com/Hylxaa/pengocok-dlmm.git
cd pengocok-dlmm
npm install            # postinstall menjalankan patch ESM @meteora-ag/dlmm (wajib)
cp .env.example .env   # Windows: copy .env.example .env
```

Isi `.env`, yang wajib cuma 2 baris:

| Variabel | Wajib | Keterangan |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | ✅ | Buat bot di [@BotFather](https://t.me/BotFather) |
| `TELEGRAM_CHAT_ID` | ✅ | Chat id Anda ([@userinfobot](https://t.me/userinfobot)). Bot **hanya** merespons chat ini. |
| `TELEGRAM_ALLOWED_USER_IDS` | opsional | Untuk grup: user id yang boleh pakai bot (pisah koma) |
| `HELIUS_API_KEY` | opsional | Tampilan balance lengkap |
| `JUPITER_API_KEY` | opsional | API key Jupiter untuk swap |
| `DRY_RUN` | opsional | `true` = simulasi, tidak ada transaksi dikirim |
| `STORE_DIR` | opsional | Folder data (wallet, RPC, posisi, setting). Kosong = folder bot. |

## Menjalankan

```bash
npm start
```

Lalu di Telegram:

1. Kirim `/start` ke bot Anda.
2. **🌐 RPC → Tambah RPC**: kirim URL RPC mainnet (`https://...`) atau API key Helius saja. Bot mengecek RPC sebelum menyimpan, pesan langsung dihapus dari chat.
3. **👛 Wallet → Tambah wallet**: kirim secret key base58. Pesan berisi key langsung dihapus dari chat.
4. Selesai. Paste CA token untuk deploy, atau buka 📊 Positions.

Untuk jalan 24/7: `pm2 start bot.js --name pengocok-dlmm` (atau systemd).

```bash
npm test         # unit tests
npm run smoke    # read-only: cek pool + active bin dari mainnet
```

## Keamanan

- Wallet dan RPC disimpan di `STORE_DIR/wallets.json` dan `rpcs.json` (permission 0600), **tidak pernah** di repo. Semua file data sudah ada di `.gitignore`.
- **Jangan pernah commit `.env` atau folder data.**
- Bot mengabaikan semua chat selain `TELEGRAM_CHAT_ID`.
- Setiap aksi on-chain (deploy / claim / exit / flip) lewat tombol konfirmasi.

## Disclaimer

LP di DLMM berisiko: impermanent loss, token dump, posisi out-of-range. Gunakan dana yang siap Anda pertaruhkan. Software disediakan as-is tanpa jaminan. DYOR.
