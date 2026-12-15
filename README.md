<p align="center">
  <img src="assets/icon.svg" width="112" alt="gh-wa-notifier icon" />
</p>

<h1 align="center">gh-wa-notifier</h1>

<p align="center">
  Kirim aktivitas GitHub kamu ke channel WhatsApp, otomatis, dari semua repo.
</p>

<p align="center">
  <a href="https://github.com/LT-SYAII/gh-wa-notifier/actions/workflows/notify.yml"><img alt="notify workflow" src="https://github.com/LT-SYAII/gh-wa-notifier/actions/workflows/notify.yml/badge.svg" /></a>
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D20.9-339933?logo=nodedotjs&logoColor=white" />
  <img alt="whatsapp" src="https://img.shields.io/badge/output-WhatsApp%20Channel-25D366?logo=whatsapp&logoColor=white" />
  <img alt="zapo-js" src="https://img.shields.io/badge/wa-zapo--js-7c3aed" />
  <img alt="github actions" src="https://img.shields.io/badge/ci-GitHub%20Actions-2088FF?logo=githubactions&logoColor=white" />
  <img alt="private" src="https://img.shields.io/badge/repo-private-6b7280?logo=github" />
</p>

---

## Daftar isi

- [Apa ini](#apa-ini)
- [Fitur](#fitur)
- [Cara kerja](#cara-kerja)
- [Format pesan](#format-pesan)
- [Struktur repo](#struktur-repo)
- [Persyaratan](#persyaratan)
- [Setup](#setup)
- [Menjalankan lokal](#menjalankan-lokal)
- [GitHub Actions](#github-actions)
- [Desain dan keputusan](#desain-dan-keputusan)
- [Keamanan dan privasi](#keamanan-dan-privasi)
- [Batasan dan risiko](#batasan-dan-risiko)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Status verifikasi](#status-verifikasi)

## Apa ini

`gh-wa-notifier` memantau **seluruh aktivitas** akun GitHub `LT-SYAII` lewat
[GitHub Events API](https://docs.github.com/en/rest/activity/events) dan
mengirim ringkasannya ke channel WhatsApp `120363428696297330@newsletter`.

Karena yang dibaca adalah feed event milik akun, **tidak perlu memasang
workflow di setiap repo**. Satu workflow di satu repo notifier sudah cukup.

Pengiriman WhatsApp memakai [`zapo-js`](https://zapo.to), implementasi protokol
WhatsApp Web untuk Node.js (bukan API resmi WhatsApp).

## Fitur

| Fitur | Keterangan |
| --- | --- |
| Semua repo sekaligus | Sumber data adalah Events API akun, termasuk repo private yang bisa diakses token |
| Filter event penting | Push commit, branch/tag baru, PR dibuka/merged, release |
| Dedupe | Event yang sudah terkirim tidak dikirim ulang, state disimpan antar run |
| Bootstrap aman | Run pertama menandai event lama tanpa mengirim, channel tidak dibanjiri |
| ETag / 304 | Hemat rate limit GitHub saat tidak ada perubahan |
| Hemat koneksi | Tidak connect ke WhatsApp kalau tidak ada event baru |
| Ringkasan padat | Push beruntun ke repo+branch sama digabung, maksimal 5 baris per pesan |
| Bold + simbol + link | Format WhatsApp native tanpa emoji, tiap baris ada link event |
| Satu penulis | `concurrency` mencegah dua run paralel merusak SQLite sesi |

## Cara kerja

```mermaid
flowchart LR
  A[GitHub Actions<br/>cron */5 menit] --> B[scripts/notify.mjs]
  B --> C[GET /users/LT-SYAII/events]
  C --> D{filter + dedupe}
  D -- tidak ada event baru --> E[selesai<br/>tanpa connect WA]
  D -- ada event baru --> F[zapo-js connect<br/>state.sqlite]
  F --> G[newsletter.send]
  G --> H[(Channel WhatsApp)]
  F --> I[disconnect<br/>flush state]
  I --> J[simpan seen.json<br/>Actions cache]
```

Urutan satu run:

1. Restore state `.state/` dari Actions cache (atau seed terenkripsi dari release).
2. Fetch event GitHub (dengan `If-None-Match` bila ada ETag).
3. Normalisasi dan filter jenis event.
4. Buang event yang id-nya sudah ada di `.state/seen.json`.
5. Kalau kosong: selesai tanpa membuka koneksi WhatsApp.
6. Kalau ada: connect, tunggu `open`, kirim satu pesan ke channel, `disconnect`.
7. Update `seen.json` hanya setelah kirim sukses, lalu simpan cache dengan key baru.

## Format pesan

Contoh nyata output `lib/format.mjs`:

```text
*LT-SYAII* • *3 aktivitas baru*

1. *push* main di *LT-SYAII/portofolio*: 2 commits "fix: nav rusak" ↗ https://github.com/LT-SYAII/portofolio/compare/aaa111...bbb222
2. *PR #12 merged* di *LT-SYAII/api*: Tambah rate limit ↗ https://github.com/LT-SYAII/api/pull/12
3. *branch baru* feat/login di *LT-SYAII/web* ↗ https://github.com/LT-SYAII/web
```

Aturan:

- Hanya bold WhatsApp (`*teks*`), simbol (`•`, `↗`, `…`), tanpa emoji.
- Maksimal 5 event per pesan, sisanya diringkas `… *N* aktivitas lain`.
- `*` di judul/commit message dinetralkan jadi `∗` agar bold tidak rusak.

## Struktur repo

```text
.
├── .github/workflows/notify.yml   # cron + manual, concurrency 1
├── assets/icon.svg               # icon repo
├── scripts/
│   ├── notify.mjs                # orkestrasi utama (--dry-run)
│   └── pair.mjs                  # pairing WhatsApp sekali (readline / QR)
├── lib/
│   ├── wa-client.mjs             # store SQLite + WaClient
│   ├── github.mjs                # Events API + ETag + error terstruktur
│   ├── format.mjs                # event -> teks pesan (pure)
│   └── dedupe.mjs                # state seen-id (pure)
├── test/
│   ├── format.test.mjs
│   └── dedupe.test.mjs
├── AGENTS.md                     # kontrak kerja untuk agent
├── README.md
└── package.json
```

## Persyaratan

- Node.js **>= 20.9** (lokal: sudah tersedia Node 26).
- Akun WhatsApp yang **admin** di channel target.
- Token GitHub dengan akses baca event akun (`read:user` untuk classic PAT).
- `gh` CLI (opsional, untuk membuat secret, release, dan menjalankan workflow).

## Setup

### 1. Install

```bash
npm install
```

### 2. Pairing WhatsApp (sekali, di mesin ini)

```bash
npm start
```

Kamu akan diminta mengetik nomor WhatsApp (readline):

- isi nomor, contoh `628123456789` → dapat kode 8 digit di terminal;
- kosongkan → QR ditampilkan untuk scan (WhatsApp → Perangkat tertaut).

Alternatif non-interaktif:

```bash
PAIR_PHONE=628123456789 npm run pair
```

State tersimpan di `.state/state.sqlite` (gitignored, jangan pernah di-commit).

### 3. Seed state untuk Actions

Cache Actions bisa kosong (run pertama atau eviction), jadi state perlu seed:

```bash
gpg --batch --yes --symmetric --cipher-algo AES256 \
  -o state.sqlite.gpg .state/state.sqlite
gh release create wa-state state.sqlite.gpg \
  --title "WhatsApp state seed" --notes "state terenkripsi"
```

Workflow mengunduh `state.sqlite.gpg` dari release tag `wa-state` dan
mendekripsinya dengan `WA_STATE_PASSPHRASE` hanya bila cache kosong.

### 4. Secrets dan variables

```bash
gh secret set GH_PAT               # token GitHub, minimal read:user
gh secret set WA_STATE_PASSPHRASE  # passphrase enkripsi seed
gh variable set WA_TARGET_JID --body "120363428696297330@newsletter"  # opsional
```

| Nama | Jenis | Isi |
| --- | --- | --- |
| `GH_PAT` | secret | Token baca Events API |
| `WA_STATE_PASSPHRASE` | secret | Passphrase dekripsi seed state |
| `WA_TARGET_JID` | variable | Target kirim, default channel di atas |

### 5. Jalankan workflow

```bash
gh workflow run notify.yml
gh run watch
```

## Menjalankan lokal

```bash
# kirim sungguhan (butuh sesi pairing)
GH_PAT="$(gh auth token)" npm run notify

# preview pesan: tanpa connect WA, tanpa ubah state
GH_PAT="$(gh auth token)" npm run notify -- --dry-run

# preview seolah-olah event tertentu sudah terkirim
WA_STATE_DIR=/tmp/opencode/wa-state GH_PAT="$(gh auth token)" npm run notify -- --dry-run
```

## GitHub Actions

Workflow `.github/workflows/notify.yml`:

- **Trigger**: `schedule` tiap 5 menit + `workflow_dispatch`.
- **Concurrency**: grup `wa-notify`, `cancel-in-progress: false` (SQLite satu penulis).
- **Cache**: `actions/cache/restore` dengan `restore-keys: wa-state-`, disimpan
  ulang dengan key unik `wa-state-${{ github.run_id }}`.
- **Timeout**: 10 menit, Node 22, `npm ci`.

> [!NOTE]
> Cron GitHub Actions minimum 5 menit dan bisa telat 1-10 menit saat beban
> tinggi. Ini polling, bukan webhook real-time.

## Desain dan keputusan

- **At-least-once**: `seen.json` diperbarui setelah kirim sukses. Kalau run mati
  di tengah, event bisa terkirim dua kali, tapi tidak hilang.
- **Bootstrap**: run pertama tanpa state hanya mencatat id lama. Override
  `BOOTSTRAP_SEND=1` bila ingin mengirim semuanya.
- **ETag**: respons `304 Not Modified` tidak memakan rate limit.
- **Murni vs I/O**: `format.mjs` dan `dedupe.mjs` bebas I/O sehingga dites unit.
- **Id event sebagai string**: menghindari kehilangan presisi angka di JS.
- **Satu sesi**: `sessionId` konstan `lt-notifier`; ganti = kredensial orphan.

## Keamanan dan privasi

- Tidak ada token, nomor, atau state mentah di kode/commit; semua lewat secrets.
- `.gitignore` memuat `.state/`, `*.sqlite`, `*.gpg`, `.env`.
- Kredensial WhatsApp (`WaAuthCredentials`) adalah kunci device: siapa pun yang
  memegangnya bisa menyamar sebagai device. Seed disimpan terenkripsi.
- Log memask JID/nomor, tidak mencetak kredensial.
- Repo dibuat private.

## Batasan dan risiko

> [!WARNING]
> `zapo-js` bukan API resmi WhatsApp. Nomor berisiko dibatasi atau diblokir.
> Jangan pakai nomor yang kritis.

- **Bukan real-time**: delay realistis 5-15 menit.
- **IP datacenter Actions**: peluang sesi di-logout lebih tinggi. Bila terjadi,
  run gagal dengan pesan logout dan perlu pairing ulang.
- **Cache bisa hilang**: butuh seed ulang atau re-pair.
- **Channel**: hanya admin yang bisa posting.
- **Fallback**: bila sesi sering putus, jalankan sender di server persisten
  (systemd), Actions cukup polling lalu memicu sender.

## Troubleshooting

| Gejala | Penyebab umum | Solusi |
| --- | --- | --- |
| `GH_PAT belum diset` | secret/env tidak ada | set `GH_PAT` |
| `LOGOUT terdeteksi` | device di-unlink dari HP | pairing ulang `npm start` |
| `Tidak ada state WhatsApp` | cache kosong, seed hilang | upload seed atau pairing ulang |
| `403 rate_limited_or_forbidden` | rate limit token | tunggu reset / cek token |
| Tidak ada QR muncul | `connect()` resolve sebelum pairing | jalankan versi terbaru (sudah diperbaiki: menunggu event pairing) |
| Pesan tidak terkirim ke channel | akun bukan admin | jadikan admin channel |

## Development

```bash
npm test          # 21 unit test (format + dedupe)
npm run check     # syntax check script
npm run lint:md   # markdownlint README/AGENTS
```

## Status verifikasi

| Bagian | Status |
| --- | --- |
| Unit test `format` + `dedupe` | lolos: 21/21 |
| Fetch Events API live + format pesan (`--dry-run`) | teruji dengan akun LT-SYAII |
| Store SQLite + konstruksi `WaClient` + `newsletter.send` | smoke test lolos |
| Pairing: koneksi dan render QR | teruji live (`npm start`) |
| Kirim ke channel WhatsApp sungguhan | belum (butuh scan QR dari HP) |
| Run penuh di GitHub Actions | belum (butuh secrets + seed state) |

---

<p align="center">
  <sub>Private repository. Dibuat untuk LT-SYAII.</sub>
</p>
