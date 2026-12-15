# gh-wa-notifier

Kirim aktivitas GitHub (push commit, branch/tag baru, PR, release) ke channel
WhatsApp lewat GitHub Actions. Satu workflow melacak **semua repo** yang kamu
kerjakan, tidak perlu memasang apa pun di tiap repo.

Library WhatsApp: [`zapo-js`](https://zapo.to) (implementasi protokol WhatsApp Web,
bukan API resmi WhatsApp).

## Cara kerja

```
GitHub Actions (cron */5 menit)
  └─ node scripts/notify.mjs
       ├─ GET /users/LT-SYAII/events   (GitHub Events API, semua repo)
       ├─ filter PushEvent / CreateEvent / PullRequestEvent / ReleaseEvent
       ├─ buang event yang sudah terkirim (.state/seen.json)
       ├─ connect zapo-js (sesi tersimpan di .state/state.sqlite)
       ├─ newsletter.send ke 120363428696297330@newsletter
       └─ disconnect, simpan state ke Actions cache
```

- **Polling, bukan webhook**: delay realistis ~5–15 menit (cron GitHub bisa telat).
- **Dedupe** berbasis id event; state disimpan di Actions cache + `seen.json`.
- **Bootstrap**: run pertama hanya mencatat event lama tanpa mengirim (tidak
  membanjiri channel). Override dengan `BOOTSTRAP_SEND=1`.
- **At-least-once**: state baru diperbarui setelah kirim sukses, jadi lebih baik
  terkirim dua kali daripada hilang.
- Push beruntun ke repo+branch yang sama digabung jadi satu baris.

## Struktur

```
.github/workflows/notify.yml   # cron + manual, concurrency 1
scripts/notify.mjs            # orkestrasi utama (--dry-run didukung)
scripts/pair.mjs              # pairing WhatsApp sekali (lokal)
lib/wa-client.mjs             # store sqlite + WaClient
lib/github.mjs                # Events API + ETag
lib/format.mjs                # event -> teks pesan (pure)
lib/dedupe.mjs                # state seen-id (pure)
test/                         # node --test
```

## Setup

### 1. Install

```bash
npm install
```

### 2. Pairing WhatsApp (sekali, di mesin ini)

```bash
npm start
```

Kamu akan diminta mengetik nomor WhatsApp (readline): isi nomor (contoh
`628123456789`) untuk dapat kode 8 digit, atau kosongkan untuk scan QR
(WhatsApp -> Perangkat tertaut). Alternatif non-interaktif:

```bash
PAIR_PHONE=628123456789 npm run pair
```

Akun yang di-pair **harus admin channel** `120363428696297330@newsletter`.
State tersimpan di `.state/state.sqlite` (di-gitignore, jangan pernah di-commit).

### 3. Seed state untuk Actions

Cache Actions bisa kosong (run pertama / eviction), jadi state perlu seed:

```bash
gpg --batch --yes --symmetric --cipher-algo AES256 \
  -o state.sqlite.gpg .state/state.sqlite
gh release create wa-state state.sqlite.gpg --title "WhatsApp state seed" --notes "state terenkripsi"
```

Workflow mengunduh `state.sqlite.gpg` dari release tag `wa-state` dan
mendekripsinya dengan `WA_STATE_PASSPHRASE` hanya bila cache kosong.

### 4. Secrets & variables repo

```bash
gh secret set GH_PAT                 # token GitHub, minimal read:user
gh secret set WA_STATE_PASSPHRASE    # passphrase enkripsi seed
# opsional: ubah target
gh variable set WA_TARGET_JID --body "120363428696297330@newsletter"
```

### 5. Push dan aktifkan

```bash
git init && git add -A && git commit -m "feat: notifier aktivitas GitHub ke WhatsApp"
gh repo create gh-wa-notifier --private --source . --push
gh workflow run notify.yml && gh run watch
```

## Development

```bash
npm test                     # 21 unit test (format + dedupe)
npm run notify -- --dry-run   # butuh GH_PAT; cetak pesan tanpa kirim/ubah state
npm run check                # syntax check
```

## Batasan & risiko (baca ini)

- **Bukan real-time**: cron minimum 5 menit, bisa telat 1–10 menit saat beban tinggi.
- **zapo-js bukan API resmi**: nomor WhatsApp berisiko dibatasi/diblokir. Jangan
  pakai nomor kritis.
- **IP datacenter Actions** menambah peluang sesi di-logout. Workflow akan gagal
  dengan `LOGOUT terdeteksi` bila itu terjadi → pairing ulang.
- **Cache bisa hilang** (eviction / tidak diakses lama) → bot berhenti sampai
  state di-seed ulang atau re-pair.
- Channel hanya bisa diposting oleh admin channel.
- Fallback bila sesi sering putus: jalankan sender sebagai service di server
  persisten, Actions cukup polling lalu memicu sender.

## Status verifikasi

| Bagian | Status |
|---|---|
| Unit test `format` + `dedupe` | lolos: 21/21 |
| Fetch Events API live + format pesan (`--dry-run`) | teruji dengan akun LT-SYAII |
| Store SQLite + konstruksi `WaClient` + `newsletter.send` | smoke test lolos |
| Kirim ke channel WhatsApp sungguhan | belum (butuh pairing) |
| Run penuh di GitHub Actions | belum (butuh repo + secrets) |
