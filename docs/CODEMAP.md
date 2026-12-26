# Peta kode bot DLMM

Mulai dari fitur atau gejalanya. Path di bawah relatif ke root repo. Peta ini mengikuti kode di working tree, bukan salinan di GitHub. `docs/superpowers/` menyimpan rencana dan desain awal, bukan acuan perilaku saat ini.

## Dari tombol ke kode

| Fitur | File yang dibuka dulu | Ke mana alurnya lanjut / tes terdekat |
|---|---|---|
| Telegram dan sesi | `telegram.js`, `bot.js`, `bot/session.js` | `bot.js` mencocokkan prefix callback terpanjang, memeriksa wallet, lalu meneruskan ke handler. Menu mereset sesi. Tes: `test/no-wallet-start.test.js`. |
| Cari pool dan deploy | `bot/deploy.js`, `bot/pool-card.js` | `findPools` mencari pool klasik dan Pro. `panelButtons` menampilkan pilihan; `confirmScreen` membaca harga; `onConfirm` memilih engine dari `pool.kind`. Tes: `test/deploy-pools.test.js`, `test/deploy-panel.test.js`. |
| Tombol cepat amount/range | `bot/presets.js`, `bot/deploy.js`, `bot/settings.js`, `store.js` | Parser, label, dan pencocokan preset ada di `bot/presets.js` dan dipakai panel deploy maupun Settings. Preset cocok hanya kalau down **dan** up sama. Hasilnya ditulis ke `amountPresets` / `rangePresets` global. Preset mengubah isi tombol, tidak menyimpan paket strategi, dan tidak mengirim transaksi. Tes: `test/deploy-panel.test.js`, `test/store.test.js`. |
| Transaksi klasik | `engine/dlmm.js` | `deployPosition` memakai satu transaksi sampai 69 bin. Di atas itu: buat posisi, tunggu account terlihat, susun dan kirim add. Gagal di langkah mana pun setelah create menutup posisi kosong; kalau penutupan gagal atau sebagian SOL sudah masuk, hasilnya `partial: true`. Tes SDK dan visibilitas RPC: `test/dlmm.test.js`, `test/wait-owner.test.js`. |
| Transaksi Pro | `engine/dlmmPro.js` | `deployPositionPro` menggabungkan open + add jika muat; jika tidak, `openThenAdd` mengirim terpisah. `retryOnPriceMove` membatasi percobaan saat slippage (0x1783). Penutupan posisi kosong lewat `closeEmptyPro` + `closeIfEmptyPro`: `close_position` polos tanpa withdraw di RPC yang sama dengan open, dan baru dianggap berhasil kalau ada tx close **dan** account sudah hilang. Tes: `test/deploy-panel.test.js`, `test/dlmm-pro.test.js`. |
| Positions, PnL, history | `bot/positions.js`, `engine/pnl.js`, `bot/history.js` | `computePositions` menggabungkan pembacaan klasik dan Pro. Tombol `◎` / `$` (`pos:u`) mengganti satuan value, PnL, dan fees; pilihannya tersimpan di `settings.pnlUnit` dan juga dipakai PnL card (angka, %, dan warna win/lose ikut satuan yang dipilih). PnL SOL memakai deposit dalam SOL saat deposit, jadi bisa dipakai cek posisi sudah untung dalam SOL atau belum. `engine/strategy.js` mengenali strategi; `bot/pnl-card.js` merender kartu; `bot/format.js` menangani format. Tes: `test/positions-ui.test.js`, `test/pnl-card.test.js`, `test/strategy.test.js`, `test/format.test.js`. |
| Claim / Exit dan jual | `bot/positions.js` | `doClaim` / `doExit` memilih engine sesuai jenis posisi. Claim & Sell dan Exit & Sell membaca saldo token **sebelum** transaksi, lalu hanya menjual selisihnya (`claimedDelta`). Saldo lama dari mint yang sama tidak ikut terjual. Swap lewat `engine/wallet.js`. Tes: `test/claim-sell.test.js`. |
| Manual flip / Auto flip | `bot/flip-menu.js`, `auto-flip.js` | Engine dipilih dari owner pool on-chain (`poolKind`), bukan dari cache daftar posisi. `shouldFlip` membandingkan bin/kolom aktif dengan patokan terakhir. Klasik: `binMove` bin. Pro: `movePct` % harga, dikonversi ke kolom tick-spacing pool itu (`columnsForPct`). Sisi token menunggu turun, sisi SOL menunggu naik. Tes: `test/flip.test.js`, `test/dlmm-pro.test.js`. |
| Notifikasi | `bot.js`, `bot/close-watch.js` | `checkOutOfRange` hanya memberi peringatan. `runCloseWatch` memeriksa posisi yang hilang dari scan; scan parsial bukan bukti close. Tes: `test/close-watch.test.js`. |
| Wallet, saldo, RPC | `bot/wallet-menu.js`, `wallets.js`, `engine/wallet.js`; `bot/rpc-menu.js`, `rpcs.js` | Wallet aktif memilih signer. Pembacaan biasa bisa merotasi RPC; engine memakai `getPinnedConnection` untuk aksi multi-tx: satu RPC plus slot minimum dari tx terakhir yang confirmed (read-your-writes), karena satu URL bisa dilayani beberapa node yang tidak sinkron. Tes: `test/wallets.test.js`, `test/wallet.test.js`, `test/rpcs.test.js`. |

## File pendukung

- `store.js`: setting global; posisi yang dilacak bot dan history terpisah per wallet. Daftar lokal bukan inventaris lengkap posisi on-chain. `config.js` memuat default dan konfigurasi; `test/config.test.js` memeriksa kontraknya.
- `logger.js`: log harian di `./logs` relatif ke **working directory proses**, bukan lokasi source. Data runtime di `STORE_DIR` bukan bahan commit; jangan salin file wallet, URL RPC berisi key, atau env produksi ke fixture tes.
- `package.json` dan `package-lock.json`: perintah proyek dan versi dependency. `scripts/patch-anchor.js` dipakai postinstall; `scripts/smoke.js` mengecek pencarian pool dan active bin secara read-only. Smoke tidak membuktikan deploy berhasil.
- `win.png`, `lose.png`, `fonts/`: aset kartu. `.env.example` untuk template konfigurasi; `.gitignore` untuk pengecualian data lokal.

## Bug yang sudah ditutup (jangan sampai balik)

| Bug | Perbaikan | Penjaga |
|---|---|---|
| Deploy Pro gagal 0xbbf, lalu muncul posisi 0 SOL | Open + add jadi 1 transaksi; jalur cadangan menunggu account terlihat dan menutup posisi kosong kalau add gagal. | `test/deploy-panel.test.js` (retry visibilitas), fork |
| Deploy Pro gagal 0x1783 (harga masuk range sebelum tx landing) | `retryOnPriceMove`: quote ulang dari state terbaru, maksimal 3x total. Tidak pernah retry kalau posisi masih terbuka. | `test/deploy-panel.test.js` (ExceededSlippage), fork dengan swap paksa |
| Deploy klasik range lebar: 0xbbf di add, posisi kosong tertinggal | `minContextSlot` = slot create, retry saat node belum sinkron, tutup posisi kosong kalau add gagal. Gagal saat **menyusun** add juga masuk jalur ini. | `test/wait-owner.test.js`, fork dengan builder dipaksa gagal |
| Exit & Sell ikut menjual saldo lama mint yang sama | Jual hanya selisih saldo sebelum vs sesudah exit. Saldo awal tidak terbaca = tidak jual. Posisi sudah tertutup = tidak jual. | `test/claim-sell.test.js` (exit & sell) |
| Cleanup Pro mengaku "rent balik" padahal RPC tertinggal | `closeEmptyPro` memakai RPC yang sama dengan open; "sudah tertutup" tanpa tx close bukan bukti, jadi hasilnya `partial` (posisi mungkin masih terbuka). | `test/deploy-panel.test.js` (closeEmptyPro), fork |
| Cleanup Pro bisa menarik posisi yang ternyata berisi (add landing tapi konfirmasi timeout) | Cleanup hanya mengirim `close_position` polos (`closeIfEmptyPro`), tanpa withdraw. Program menolak close kalau posisi masih berisi, jadi dana tidak pernah ditarik. | `test/deploy-panel.test.js` (bare close), fork: posisi berisi tetap 8/8 range |
| Konfirmasi timeout dianggap "tidak ada posisi" lalu di-retry | Hanya error preflight (`Simulation failed`) yang dianggap tidak terkirim. Timeout atau blockhash expired = status belum pasti: tidak di-retry, bot minta cek 📊 Positions. Berlaku untuk Pro dan DLMM klasik. | `test/deploy-panel.test.js` (isPreflightReject) |
| Preset `-30%` dan `-30% +5%` sama-sama tercentang | Pencocokan pakai down + up; label menampilkan up. Settings dan panel deploy pakai parser yang sama. | `test/deploy-panel.test.js` (presets) |
| Flip Pro sisi token nyisain fee token di wallet | Withdraw Pro wajib claim fee slot yang dikosongin, tapi yang dipasang ulang cuma likuiditas. Sekarang fee token dari range yang diambil ikut dipasang ke atas (`takenFeeX`, `plan.feeRaw`). Fee SOL tetap di wallet. | `test/dlmm-pro.test.js` (takenFeeX), fork: kode lama nyisa 444.66 GOAT, kode baru 0 |
| Auto flip Pro tidak pernah jalan | "Bin movement 10" dipakai mentah sebagai 10 kolom Pro. Kolom GOAT-SOL = 2.59%, jadi butuh turun 22.6%. Data 26 Des 03:15-03:22: harga turun 14.2%, auto tidak flip. Sekarang Pro pakai "Price movement %" yang dihitung per pool. | `test/flip.test.js` (Pro auto %, runner Pro, auto view) |
| Flip Pro "insufficient lamports" setelah withdraw (muncul lagi walau RPC sudah dipin) | Satu URL Helius = banyak node; pin URL tidak cukup. `getPinnedConnection` sekarang menyimpan slot tiap tx yang confirmed, lalu semua baca / simulate / kirim berikutnya membawa `minContextSlot` itu. Node yang ketinggalan (-32016) ditanya ulang sampai sinkron, jadi saldo lama tidak pernah dipakai. | `test/rpcs.test.js` (read-your-writes), fork dengan node ketinggalan: kode lama gagal persis, kode baru sukses |

## Sebelum mengubah alur transaksi

1. Ikuti callback hingga pemanggilan engine dan penulisan state. Periksa jalur gagal setelah setiap transaksi yang bisa sudah landed. Jangan menyimpulkan posisi kosong hanya dari error di chat.
2. Bedakan `0xbbf` (owner account tidak sesuai; setelah create bisa karena RPC tertinggal) dari `0x1783` (ExceededSlippage). Untuk `0xbbf`, cek owner dan slot create. Untuk `0x1783`, cek quote baru dan batas tiga percobaan **total**. Timeout konfirmasi bukan bukti bahwa transaksi gagal.
3. Jalankan suite `node --test` di lingkungan terisolasi, dengan store sementara dan tanpa wallet produksi. Untuk perubahan yang bisa mengirim transaksi, lanjutkan di fork dengan wallet uji: periksa signature, saldo, posisi yang tertinggal, dan jalur cleanup. Tes helper retry saja tidak menguji cleanup lintas RPC.
