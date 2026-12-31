# Bot AI WhatsApp Pribadi (OpenRouter + Hemat Token untuk VPS 2 GB)

Bot asisten AI WhatsApp pribadi berbasis `@whiskeysockets/baileys` (WebSocket langsung tanpa Chromium/Puppeteer) dan Node.js ESM dengan `fetch` bawaan. Dirancang agar tetap ringan (`max_memory_restart: 250M`) untuk berjalan 24 jam via PM2 di server **Debian 12 (RAM 2 GB, Node.js v26.14.0)** bersama Nginx, MariaDB, dan Laravel.

> **Peringatan Risiko Blokir:**
> Penggunaan library otomasi WhatsApp Web tidak resmi memiliki risiko pembatasan atau pemblokiran akun jika terdeteksi spam atau perilaku tidak wajar. **Sangat disarankan untuk menguji terlebih dahulu di nomor WhatsApp kedua**, gunakan `USE_PREFIX=true` saat awal uji coba, dan hindari membalas pesan massal secara agresif.

---

## Fitur Utama

- **Sangat Ringan:** Tanpa Puppeteer/Chromium/SDK AI berat. Hanya 4 dependency (`@whiskeysockets/baileys`, `dotenv`, `pino`, `qrcode-terminal`).
- **Utama OpenRouter + Rotasi Model Gratis:** Menghubungi `https://openrouter.ai/api/v1/chat/completions` dan merotasi daftar `OPENROUTER_MODELS` otomatis saat terjadi `429`, `5xx`, `404`, timeout, error jaringan, atau balasan kosong.
- **Fallback Opsional:** Mendukung `GEMINI_*` dan `GROQ_*` sebagai cadangan terakhir jika diisi di `.env`.
- **Hemat Token & Anti-Spam:**
  - *Sliding window* riwayat chat (default 6 pesan) dengan TTL (default 20 menit).
  - Pemotongan input panjang (`MAX_INPUT_CHARS=600`), batas output (`MAX_OUTPUT_TOKENS=260`), cooldown per pengirim (`COOLDOWN_MS=6000`), dan kunci `inFlightUsers`.
  - Perintah lokal **0 token**: `.ai` / `.ai menu` dan `.ai reset`.
- **Handover Manusia Otomatis:** Jika pemilik nomor membalas manual dari HP, bot otomatis berhenti merespons chat tersebut selama `PAUSE_MINUTES_ON_HUMAN` menit (default 20 menit).
- **Manajemen RAM Terbatas:** Semua cache (`history`, `cooldown`, `humanPausedUntil`, `inFlightUsers`, `sentByBotIds`) memakai *bounded Map/Set*.

---

## 1. Setup Lokal

### Prasyarat
- **Node.js 20+ LTS** (terverifikasi kompatibel untuk Node.js v26.14.0 di server).
- API key aktif dari [OpenRouter Keys](https://openrouter.ai/keys) dan daftar ID model gratis di [OpenRouter Models](https://openrouter.ai/models?max_price=0).

### Langkah Instalasi
1. Install dependency:
   ```bash
   npm install
   ```
2. Salin template environment dan lengkapi nilainya:
   ```bash
   cp .env.example .env
   ```
   Isi minimal `OPENROUTER_API_KEY` dan `OPENROUTER_MODELS` (pisahkan koma jika lebih dari satu).
3. Uji syntax dan koneksi AI sebelum menjalankan bot WA:
   ```bash
   npm run check
   npm run test-ai
   ```
4. Jalankan bot untuk pairing pertama kali:
   ```bash
   npm start
   ```
5. Buka WhatsApp di HP (disarankan nomor kedua untuk uji coba) → **Setelan / Titik Tiga** → **Perangkat Tautan (Linked Devices)** → **Tautkan Perangkat** → scan QR yang tampil di terminal.

---

## 2. Push Aman ke GitHub Private Repo

Pastikan file sensitif (`.env`, `auth/`, `node_modules/`, `logs/`) tidak pernah ikut ter-commit:

```bash
git init
git status
```

Periksa output `git status`: **pastikan `.env` dan `auth/` TIDAK ada dalam daftar untracked/staged files**.

Jika `.env` atau `auth/` terlanjur ter-track oleh Git di masa depan, keluarkan dari index tanpa menghapus file lokal:
```bash
git rm --cached .env
git rm -r --cached auth
```

Push ke GitHub Private repo:
```bash
git add .
git commit -m "feat: integrate OpenRouter model rotation and test-ai check"
git branch -M main
git remote add origin git@github.com:USERNAME/REPO-PRIVATE.git
git push -u origin main
```

---

## 3. Deploy & Update di Server Debian 12 (RAM 2 GB)

### A. Persiapan Server (Sekali Saja)
```bash
node -v   # Contoh di server: v26.14.0
npm install -g pm2
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 5
```

### B. Deploy Awal
1. Clone repo Private ke server:
   ```bash
   git clone git@github.com:USERNAME/REPO-PRIVATE.git wa-ai-bot
   cd wa-ai-bot
   ```
2. Install hanya dependency produksi:
   ```bash
   npm install --omit=dev
   ```
3. Buat `.env` di server dari `.env.example` dan isi `OPENROUTER_API_KEY` + `OPENROUTER_MODELS`:
   ```bash
   cp .env.example .env
   nano .env
   ```
4. Uji konfigurasi & koneksi AI:
   ```bash
   npm run check
   npm run test-ai
   ```
5. Scan QR *Perangkat Tautan* pertama kali di terminal:
   ```bash
   npm start
   ```
   Setelah muncul log terhubung, tekan `Ctrl + C`.
6. Jalankan 24 jam dengan PM2 dan aktifkan auto-start saat reboot:
   ```bash
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2 startup
   ```

### C. Update Bot di Server
```bash
cd /path/to/wa-ai-bot
git pull origin main
npm install --omit=dev
npm run check
pm2 restart ecosystem.config.cjs
```

---

## 4. Perintah Chat (0 Token)

Dengan `PREFIX=.ai`:
- `.ai` atau `.ai menu` — Menampilkan panduan singkat bot tanpa memanggil API AI.
- `.ai reset` — Menghapus riwayat percakapan chat tersebut dari memori.
- `.ai <pertanyaan>` — Bertanya ke AI (atau kirim pesan langsung di chat pribadi jika `USE_PREFIX=false`).
