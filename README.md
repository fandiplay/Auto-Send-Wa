# 🤖 Basic Bot WhatsApp

Bot WhatsApp modular berbasis [Baileys](https://github.com/whiskeysockets/Baileys) (Node.js). Mendukung command handler, konversi stiker, download TikTok tanpa watermark, rich HTML message, dan manajemen sesi otomatis dengan pairing code.

---

## ✨ Fitur

- 🧩 **Modular command loader** — tambah command tinggal taruh file di `src/commands/`
- 📦 **Download TikTok** — kirim link `tiktok.com` otomatis diunduh (video / slide foto)
- 🎨 **Rich HTML message** — kirim pesan HTML yang dirender WhatsApp via `.send`
- 🖼️ **Image → Sticker** — ubah gambar jadi stiker WebP langsung
- 🔊 **Audio Sticker** — gabungkan animasi/foto WebP dengan audio dalam satu pesan khusus WhatsApp (`!saudio`)
- 👥 **Manajemen grup** — kick / promote / demote (khusus admin, khusus grup)
- 🛒 **List produk & harga** — katalog sederhana
- 🔐 **Pairing code** — tidak perlu scan QR, cukup input nomor HP
- 🔄 **Reconnect otomatis** — backoff 3s → 60s + deteksi conflict/restart/logout

---

## 📦 Instalasi

Butuh **Node.js 18+**, **ffmpeg + ffprobe** (untuk `!saudio`) dan **cwebp** (untuk `!sticker`).

```bash
# 1. Clone / masuk ke folder project
cd Basic-bot-wa

# 2. Install dependencies
npm install
```

---

## 🚀 Menjalankan Bot

```bash
# Cara normal
node index.js

# Mode uji rich HTML
node test-rich.js
```

### Pertama kali dijalankan

1. Bot akan meminta **nomor WhatsApp** (format `628xxx`, contoh `6281234567890`).
2. Akan muncul **KODE PAIRING** di terminal (contoh: `ABCD-EFGH`).
3. Di WhatsApp ponsel: **Menu → Perangkat Tertaut → Hubungkan perangkat → Tautkan dengan nomor telepon** → masukkan kode.
4. Setelah terhubung, sesi tersimpan di folder `auth_session/` — mulai ulang tidak perlu pairing lagi.

---

## 📖 Daftar Perintah

Prefix yang didukung: **`!`** **`.`** **`/`**

### Command umum

| Perintah | Alias | Fungsi |
|---|---|---|
| `!menu` | `help`, `commands` | Menampilkan daftar semua command |
| `!send` | `sendhtml`, `rich`, `html` | Kirim pesan **rich HTML test** 🎨 |
| `!produk` | `listproduk`, `harga`, `price`, `list` | Menampilkan list produk & harga |
| `!sticker` | `s`, `stiker` | Ubah gambar jadi stiker (kirim gambar dengan caption / reply gambar) |
| `!saudio` | `sa`, `stickeraudio`, `stikeraudio` | Buat sticker yang berisi audio; balas video bersuara atau gabungkan visual + audio |
| `ping` / `.ping` | — | Cek status bot (`pong 🏓`) |
| `halo` / `hai` / `hi` | — | Menampilkan prompt bantuan |
| `produk` / `harga` / `list produk` | — | Menampilkan prompt list produk |

### Command khusus admin (nomor di `src/config.js` → `adminNumbers`)

| Perintah | Alias | Fungsi |
|---|---|---|
| `!balas 628xxx isi pesan` | `reply` | Admin membalas pesan ke nomor tertentu |
| `!kick @member` | `remove` | Mengeluarkan member dari grup *(grup saja)* |
| `!promote @member` | `promosi` | Menjadikan member sebagai admin *(grup saja)* |
| `!demote @admin` | `turunkan` | Menurunkan admin jadi member *(grup saja)* |

### Fitur otomatis

| Fitur | Cara pakai |
|---|---|
| 📦 TikTok downloader | Cukup kirim link `tiktok.com/...` (video atau slide) |

---

## ⚙️ Konfigurasi

Edit **`src/config.js`**:

```js
const config = {
    prefixes: ['!', '.', '/'],      // prefix command
    adminNumbers: ['6281243062755'], // nomor admin (otomatis dinormalisasi ke 62xxx)
};
```

Edit **`src/commands/products.js`** untuk mengubah list produk:

```js
const products = [
    { name: 'Produk A', price: 'Rp10.000', description: 'Deskripsi produk A' },
    // tambah produk di sini...
];
```

Edit **`src/commands/channel.js`** untuk mengisi link saluran (`ISI_LINK_KAMU`).

---

## 🧩 Menambahkan Command Baru

1. Buat file baru di `src/commands/`, misal `src/commands/kuis.js`:

```js
module.exports = {
    name: 'kuis',
    aliases: ['quiz'],
    adminOnly: false,   // true = khusus admin
    groupOnly: false,   // true = khusus grup
    description: 'Menampilkan kuis.',
    hidden: false,      // true = tidak muncul di !menu

    async execute({ sock, msg, remoteJid, args, reply }) {
        await reply({ text: '❓ Soal kuis ...' });
        return true;
    },
};
```

2. Daftarkan di **`src/commands/index.js`**:

```js
const commandModules = [
    require('./help'),
    require('./products'),
    require('./reply'),
    require('./sticker'),
    require('./richhtml'),
    // require('./kuis'),   ← tambahkan di sini
    ...require('./moderation'),
];
```

3. Restart bot. Command langsung aktif.

> 💡 **Context yang tersedia** di `execute()`: `sock`, `msg`, `remoteJid`, `rawMessage`, `args`, `senderNumber`, `senderNumbers`, `isAdmin`, `commandHandler`, `reply`.

---

## 📁 Struktur Folder

```
Basic-bot-wa/
├── index.js               # Entry point utama bot
├── test-rich.js           # Entry point uji (sama, untuk testing rich HTML)
├── package.json
├── auth_session/          # Folder sesi WhatsApp (jangan dihapus jika ingin tetap login)
├── auth_info_baileys/     # Folder sesi lama (sudah tidak dipakai)
└── src/
    ├── config.js          # Prefix & daftar admin
    ├── commands/          # Semua command ada di sini
    │   ├── index.js       # Command loader
    │   ├── help.js        # !menu
    │   ├── products.js    # !produk
    │   ├── reply.js       # !balas (admin)
    │   ├── sticker.js     # !sticker
    │   ├── richhtml.js    # !send — rich HTML message 🎨
    │   ├── channel.js     # !channel (saluran)
    │   └── moderation.js  # !kick / !promote / !demote
    ├── plugins/
    │   └── tiktok.js      # Downloader TikTok otomatis
    ├── lib/
    │   └── ssstik.js      # Scraper SSSTik
    └── utils/
        └── message.js     # Helper ekstrak pesan/sender
```

---

## 🛠️ Troubleshooting

| Masalah | Solusi |
|---|---|
| Bot minta pairing terus setiap start | Cek folder `auth_session/` ada & terisi. Jangan hapus kecuali mau login ulang. |
| Error *conflict* (440) | Ada 2 koneksi (mis. `index.js` & `test-rich.js`) dipakai bersamaan. **Jalankan salah satu saja.** |
| `❌ Session logout/rusak` | Hapus folder `auth_session/`, jalankan ulang, pairing lagi. |
| Stiker gagal (`cwebp: not found`) | Install webp tools: `pkg install webp` (Termux) / `apt install webp` (Linux) / `brew install webp` (macOS). |
| Kode pairing error | Pastikan internet stabil, nomor format `628xxx` tanpa `+` / spasi. |
| TikTok gagal download | Link harus link public (bukan private). Coba lagi beberapa saat. |

---

## ⚠️ Catatan Penting

- **Jangan jalankan `index.js` dan `test-rich.js` bersamaan** — keduanya memakai folder sesi `auth_session/` yang sama, akan terjadi *conflict* (kode 440).
- WhatsApp resmi **tidak mendukung bot otomatis**. Akun berisiko diblokir jika dipakai berlebihan → gunakan nomor **khusus bot / cadangan**.
- `auth_session/` berisi kredensial login. **Jangan di-commit ke git / GitHub** (sudah ada di `.gitignore`).

---

## 📄 Lisensi

ISC — gunakan dan modifikasi dengan bijak. © Tertulis dengan ❤️ untuk komunitas.