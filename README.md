# Auto-Send-Wa

WhatsApp bot modular berbasis Baileys dengan dashboard web untuk pairing code dan beberapa sesi WhatsApp terpisah.

## Fitur

- Dashboard web Express untuk menghubungkan akun WhatsApp menggunakan pairing code.
- Satu sesi per browser anonim; tidak ada registrasi akun.
- Penyimpanan kredensial dan Signal keys terenkripsi AES-256-GCM.
- Folder sesi terpisah dan permission file terbatas.
- Reconnect otomatis per sesi.
- Fitur bot lama tetap tersedia: command modular, TikTok downloader, stiker, audio sticker, dan moderasi grup.
- Admin command per sesi: aktif/nonaktifkan command bawaan dari dashboard, plus custom command bebas (trigger seperti `!produk` atau `#cara` dengan output yang diatur admin). `!produk` dan `!send` bawaan sudah dihapus dan bisa dibuat ulang sebagai custom command.
- Auto Send: pilih maksimal 5 grup, tulis pesan teks, atur jeda 5 menit hingga 30 hari, lalu Start / Pause / Stop.
- Riwayat pengiriman per grup dan penyimpanan jadwal di disk persisten.
- Runner terminal lama tetap tersedia lewat `npm run cli`.

## Persyaratan

- Node.js 22.13 atau lebih baru (database memakai `node:sqlite` bawaan Node, tanpa dependency native).
- Akun WhatsApp yang akan ditautkan harus milik pengguna atau digunakan dengan izin pemiliknya.
- Server dengan koneksi internet stabil dan storage persisten.

## Menjalankan web dashboard

```bash
npm install
cp .env.example .env
openssl rand -base64 32
```

Masukkan hasil perintah terakhir ke `WA_SESSION_ENCRYPTION_KEY` di environment server. Jangan commit key tersebut. Simpan backup key secara aman: tanpa key yang sama, sesi terenkripsi yang sudah tersimpan tidak dapat dibaca kembali.

Atur environment berikut pada process manager / hosting:

- `PORT=3000`
- `NODE_ENV=production`
- `TRUST_PROXY=1` jika aplikasi berada di belakang reverse proxy tepercaya.
- `WA_SESSIONS_DIR=./data/wa-sessions`
- `WA_DB_PATH=./data/bot.db` (database SQLite untuk jadwal Auto Send, filter command, dan custom command)
- `WA_AUTOSEND_DIR` / `WA_COMMANDS_DIR` (opsional; folder JSON lama, hanya dibaca sekali untuk migrasi otomatis ke SQLite)
- `WA_MAX_SESSIONS=25` (batas sesi WhatsApp aktif; sesuaikan dengan kapasitas server)
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (wajib; login Google untuk dashboard)
- `GOOGLE_REDIRECT_URI=https://domain-kamu/auth/google/callback` (harus sama persis dengan yang didaftarkan di Google Cloud Console)
- `GOOGLE_ALLOWED_EMAILS` (opsional; daftar email yang boleh login, pisahkan koma. Kosong = semua akun Google boleh)
- `WA_SESSION_ENCRYPTION_KEY=<base64-32-byte-key>`

Jalankan:

```bash
npm start
```

Buka dashboard melalui domain HTTPS yang diarahkan ke port aplikasi. Gunakan HTTPS di reverse proxy; cookie browser hanya dikirim sebagai HttpOnly + Secure di production. Pastikan direktori `data/` (sesi terenkripsi dan `bot.db`) berada pada disk persisten dan tidak dapat diakses publik.

## Login Google (wajib)

Dashboard dan seluruh API terkunci di belakang login Google. Buat OAuth Client ID tipe **Web application** di [Google Cloud Console](https://console.cloud.google.com/apis/credentials), daftarkan Authorized redirect URI `https://domain-kamu/auth/google/callback`, lalu masukkan Client ID dan Client Secret ke environment server. Untuk membatasi siapa yang boleh masuk, isi `GOOGLE_ALLOWED_EMAILS` dengan email kamu.

Login pertama dari browser yang sebelumnya memakai dashboard anonim akan menempelkan akun Google ke data lama (sesi WhatsApp, custom command, jadwal Auto Send tetap nyambung tanpa pairing ulang). Setelah itu, login dari perangkat mana pun masuk ke data yang sama. Tanpa `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, dashboard menampilkan halaman login dengan pesan belum dikonfigurasi dan API menolak akses.

## Pairing

1. Buka dashboard dan login dengan Google.
2. Masukkan nomor dalam format internasional (contoh `62812...`).
3. Tunggu pairing code tampil.
4. Di WhatsApp, buka **Perangkat tertaut → Tautkan perangkat → Tautkan dengan nomor telepon**.
5. Masukkan pairing code dan tunggu status Connected.

Setiap browser mendapatkan token acak HttpOnly yang menjadi identitas sesi anonim. Token itu adalah satu-satunya cara browser tersebut mengelola sesi; menghapus cookie browser dapat membuat sesi lama tidak bisa dikelola lagi. Jangan membagikan browser profile atau pairing code.

## Auto Send

Setelah WhatsApp terhubung, dashboard memuat daftar grup yang diikuti akun. Pilih maksimal lima grup, tulis pesan teks, atur jeda minimal lima menit (maksimal 30 hari), simpan jadwal, lalu tekan **Start**. Setiap siklus mengirim pesan ke seluruh grup pilihan; jeda dihitung setelah satu siklus selesai. Jadwal disimpan di database SQLite (`data/bot.db`) dan dipulihkan sebagai **Paused** setelah server restart agar pengiriman tidak berjalan tanpa pemeriksaan ulang. Riwayat terakhir disimpan untuk tiap jadwal.

Gunakan hanya pada grup yang memang menyetujui pesan otomatis. Batas lima grup bukan pengganti persetujuan penerima.

## Admin — Filter & Custom Command

Di panel **Admin — Filter & Custom Command**, centang command bawaan yang boleh dipakai user lalu tekan **Simpan filter command**. Command yang tidak dicentang tidak direspons bot dan tidak muncul di `!menu`. Command khusus admin (mis. moderasi) tetap hanya bisa dipakai admin bot walaupun dicentang.

Custom command dibuat dengan trigger berawalan `!`, `.`, `/`, atau `#` diikuti nama bebas, contoh `!produk` atau `#cara`, beserta output pesan dan deskripsi opsional untuk `!menu`. Trigger tidak boleh bentrok dengan command bawaan atau custom command lain. Maksimal 50 custom command per sesi, output maksimal 4.000 karakter. Pengaturan disimpan per sesi di database SQLite (`data/bot.db`) dan berlaku langsung tanpa restart.

## Menjalankan bot terminal lama

```bash
npm run cli
```

Runner terminal memakai folder `auth_session/` lama dan terpisah dari sesi web di `data/wa-sessions/`.

## Pengujian

```bash
npm test
```

## Catatan keamanan dan kompatibilitas

- Baileys adalah library tidak resmi yang berkomunikasi dengan WhatsApp Web. Penggunaan otomatis dapat melanggar ketentuan WhatsApp atau menyebabkan pembatasan akun. Gunakan dengan tanggung jawab dan hindari pesan massal/spam.
- Pairing code memberi akses perangkat tertaut ke akun WhatsApp. Tautkan hanya akun sendiri atau akun yang pemiliknya memberi izin.
- Kredensial dan Signal keys disimpan terenkripsi dengan AES-256-GCM. Kunci enkripsi tidak disimpan bersama file sesi.
- Tanpa login, kepemilikan sesi bergantung pada cookie anonim browser. Ini bukan sistem identitas akun yang dapat dipulihkan.
- Untuk deployment publik, gunakan HTTPS, firewall, backup terenkripsi, pembatasan resource, serta monitoring. Tambahkan autentikasi dan kebijakan kuota sebelum membuka layanan ke publik secara luas.
- `useMultiFileAuthState` tetap digunakan hanya pada runner CLI lama; web dashboard memakai encrypted custom auth store.

## Lisensi

ISC.
