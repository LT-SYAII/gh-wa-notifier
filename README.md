# gh-wa-notifier

<p align="center">
  <img src="assets/icon.svg" alt="gh-wa-notifier" width="96" />
</p>

<p align="center">
  <a href="https://github.com/LT-SYAII/gh-wa-notifier/actions/workflows/ci.yml"><img alt="ci" src="https://github.com/LT-SYAII/gh-wa-notifier/actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D22.13.0-339933?logo=nodedotjs&logoColor=white" />
  <img alt="whatsapp" src="https://img.shields.io/badge/output-WhatsApp-25D366?logo=whatsapp&logoColor=white" />
  <img alt="zapo-js" src="https://img.shields.io/badge/wa-zapo--js-7c3aed" />
  <img alt="self-hosted" src="https://img.shields.io/badge/runtime-self--hosted%20daemon-0ea5e9" />
  <img alt="public" src="https://img.shields.io/badge/repo-public-2ea44f?logo=github" />
</p>

Notifier **self-hosted**: memantau aktivitas akun GitHub-mu (push, branch/tag,
PR, release) di semua repo, lalu mengirim ringkasannya ke WhatsApp channel atau
chat pribadi. Jalankan sebagai daemon di server sendiri (VPS, dedicated,
atau mesin lokal) dengan sesi WhatsApp dan token GitHub milikmu sendiri.

Bukan SaaS, bukan layanan resmi WhatsApp, dan tidak membutuhkan GitHub Actions
untuk beroperasi.

## Fitur

- Daemon persistent: koneksi WhatsApp, polling GitHub, pengiriman, dan
  reconnect berjalan dalam satu proses (`npm start`).
- Semua repo sekaligus lewat GitHub Events API akun (repo private ikut bila
  token punya akses).
- Deduplikasi persisten (`seen.json`) + ETag agar polling hemat kuota.
- Pesan ringkas: maksimal 5 baris, push ke repo+branch sama digabung.
- Satu penulis per state directory (lock), SQLite WAL dengan checkpoint aman.
- Mode satu siklus (`npm run notify`) untuk cron, debugging, atau systemd timer.
- Tidak ada identitas maintainer sebagai default: semua konfigurasi diisi
  operator.

## Arsitektur

```mermaid
flowchart LR
  subgraph Daemon["npm start (daemon)"]
    S[Session WhatsApp<br/>connect/reconnect/send] -->|open| D[Daemon orchestrator]
    P[Poller interval] -->|runOnce| C[Notification cycle]
    C -->|fetch| G[(GitHub Events API)]
    C -->|dedupe| J[(seen.json)]
    C -->|send| S
    D --> P
    D --> S
  end
  W[(state.sqlite<br/>kredensial + Signal)] --- S
  S <-->|zapo-js| WA[WhatsApp]
  C -->|format| M[Pesan]
  M --> WA
```

| Modul | Tanggung jawab |
| --- | --- |
| `scripts/start.mjs` | Entry daemon: config, lock, pairing, session, poller, shutdown |
| `scripts/notify.mjs` | Satu siklus notifikasi |
| `lib/session.mjs` | Lifecycle WhatsApp: connect, reconnect, send, checkpoint |
| `lib/poller.mjs` | Penjadwal interval, anti-overlap |
| `lib/cycle.mjs` | fetch → filter → dedupe → format → kirim → persist |
| `lib/daemon.mjs` | Orkestrasi start/stop |
| `lib/config.mjs` | Parsing + validasi environment |
| `lib/lock.mjs` | Lock per state dir (single writer) |
| `lib/reconnect.mjs` | Backoff reconnect untuk close transien |
| `lib/pairing-flow.mjs` | Alur QR/kode pairing |
| `lib/github.mjs` | Events API, ETag, error terstruktur |
| `lib/format.mjs`, `lib/dedupe.mjs` | Fungsi murni (dites unit) |
| `lib/wa-client.mjs` | Store SQLite + `WaClient` |

## Persyaratan

- Node.js **22.13+** (ESM). Diperlukan karena `@zapo-js/store-sqlite` memakai
  `node:sqlite` lewat `driver: 'auto'` bila `better-sqlite3` tidak terpasang.
- Nomor WhatsApp yang akan dijadikan device tertaut (boleh nomor bot terpisah).
- Akun tersebut harus bisa posting ke channel target (admin), bila memakai channel.
- GitHub PAT dengan akses baca events (`read:user` cukup untuk classic PAT).

## Instalasi

```bash
git clone https://github.com/LT-SYAII/gh-wa-notifier.git
cd gh-wa-notifier
npm install
install -m 600 .env.example .env
```

`.env` memuat token dan nomor pairing, jadi selalu `0600` (langkah di atas
sudah begitu; jangan diganti dengan `cp` biasa yang mengikuti umask).

Isi `.env`:

```dotenv
GH_PAT=github_pat_...
GH_USER=username-github-kamu
WA_TARGET_JID=1234567890@newsletter
```

`WA_TARGET_JID` adalah JID tujuan: `...@newsletter` untuk channel (dikirim via
`client.newsletter.send`) atau `...@s.whatsapp.net` untuk chat pribadi.

## Pairing

Pairing dilakukan otomatis oleh `npm start` saat belum ada sesi WhatsApp.
Cukup jalankan:

```bash
npm start
```

- Bila terminal TTY, kamu ditanya nomor WhatsApp (kode negara, tanpa `+`), lalu
  kode 8 digit diketik di HP: **WhatsApp → Perangkat tertaut → Tautkan dengan
  nomor telepon**. Kosongkan nomor untuk mode QR.
- Headless (systemd/server tanpa TTY): isi `PAIR_PHONE` di `.env`; kode pairing
  muncul di log dan kamu ketik di HP.
- Setelah pairing sukses, daemon otomatis lanjut ke polling - tidak perlu
  command lain. Jangan tutup terminal sebelum muncul pesan sesi aktif: library
  harus menyelesaikan reconnect pasca-pairing (`isNewLogin`) sebelum socket
  boleh ditutup.

State tersimpan di `.state/state.sqlite` (gitignored, permission ketat).

## Menjalankan

### Daemon (utama)

```bash
npm start
```

Urutannya: validasi config → lock → buka store → pairing bila belum ada sesi
(TTY atau `PAIR_PHONE`) → connect WhatsApp → polling GitHub tiap
`POLL_INTERVAL_MS` → kirim event baru → reconnect bila koneksi putus.
Berhenti dengan Ctrl+C (graceful: poller dihentikan, siklus aktif ditunggu,
disconnect, checkpoint WAL, lock dilepas).

### Satu siklus

```bash
npm run notify              # satu siklus
npm run notify -- --dry-run # cetak pesan tanpa kirim
npm start -- --once         # satu siklus lewat entry daemon (cron)
```

### Dry-run

```bash
GH_PAT="$(gh auth token)" GH_USER=namamu WA_TARGET_JID=123@newsletter \
  npm run notify -- --dry-run
```

Dry-run tidak membuka koneksi WhatsApp dan tidak menulis state.

## Konfigurasi

| Nama | Wajib | Default | Keterangan |
| --- | --- | --- | --- |
| `GH_PAT` | ya | - | Token GitHub untuk Events API |
| `GH_USER` | ya | - | Akun GitHub yang dipantau |
| `WA_TARGET_JID` | ya | - | Tujuan kirim |
| `WA_STATE_DIR` | tidak | `.state` | Lokasi state (SQLite + seen.json + lock) |
| `POLL_INTERVAL_MS` | tidak | `300000` | Interval polling (10 detik - 24 jam) |
| `WA_LOG_LEVEL` | tidak | `info` | Level log library (`debug` untuk detail protokol) |
| `BOOTSTRAP_SEND` | tidak | - | `1` = kirim semua event lama pada run pertama |
| `PAIR_PHONE` | tidak | - | Nomor untuk pairing code (lewati prompt) |
| `DRY_RUN` | tidak | - | `1` = cetak pesan tanpa kirim/update state |

`.env` dibaca otomatis oleh `npm start`/`npm run notify`
(`node --env-file-if-exists=.env`). Environment eksplisit selalu menang.

Validasi dilakukan sebelum aplikasi mulai: field wajib kosong, JID tidak valid,
atau interval di luar batas akan menghentikan proses dengan pesan jelas
(exit code 78).

## Deployment server (systemd)

Contoh unit ada di [`deploy/gh-wa-notifier.service`](deploy/gh-wa-notifier.service).

```bash
sudo useradd --system --home /opt/gh-wa-notifier --shell /usr/sbin/nologin gh-wa-notifier
sudo mkdir -p /opt/gh-wa-notifier
sudo chown gh-wa-notifier:gh-wa-notifier /opt/gh-wa-notifier

# clone repo sebagai user service (atau clone lalu chown)
sudo -u gh-wa-notifier git clone https://github.com/LT-SYAII/gh-wa-notifier.git /opt/gh-wa-notifier
cd /opt/gh-wa-notifier
sudo -u gh-wa-notifier npm install
sudo -u gh-wa-notifier install -m 600 .env.example .env
sudo -u gh-wa-notifier nano .env        # isi GH_PAT, GH_USER, WA_TARGET_JID
sudo -u gh-wa-notifier npm start        # pairing sekali (interaktif), lalu Ctrl+C

sudo cp deploy/gh-wa-notifier.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now gh-wa-notifier
journalctl -u gh-wa-notifier -f
```

Update aplikasi:

```bash
sudo systemctl stop gh-wa-notifier
sudo -u gh-wa-notifier git -C /opt/gh-wa-notifier pull
sudo -u gh-wa-notifier npm install
sudo systemctl start gh-wa-notifier
```

### Docker (opsional)

Docker bukan jalur utama. Daemon hanya butuh Node 22.13+ dan volume state
persisten, mis.:

```bash
docker run -d --name gh-wa-notifier \
  --env-file .env \
  -v "$PWD/.state:/app/.state" \
  -w /app node:22-slim \
  node scripts/start.mjs
```

Pairing tetap harus interaktif di host yang sama dengan volume `.state`.

## Backup dan recovery

State adalah kunci device: perlakukan seperti password.

```bash
# berhenti dulu agar WAL di-checkpoint (Ctrl+C / systemctl stop)
sudo systemctl stop gh-wa-notifier
umask 077   # archive berisi kunci device, jangan world-readable
tar -C /opt/gh-wa-notifier -czf /root/state-backup.tar.gz .state
# enkripsi wajib sebelum file disalin ke tempat lain, lalu hapus plaintext
gpg --symmetric --cipher-algo AES256 /root/state-backup.tar.gz
rm -f /root/state-backup.tar.gz
```

Restore (cek arsip dulu; gagal = berhenti, jangan menimpa state yang masih valid):

```bash
sudo systemctl stop gh-wa-notifier
gpg -d -o /tmp/state-backup.tar.gz /root/state-backup.tar.gz.gpg
tar -tzf /tmp/state-backup.tar.gz | grep -q '^\./state\.sqlite$' || { echo "arsip tidak valid"; exit 1; }
tar -C /opt/gh-wa-notifier -xzf /tmp/state-backup.tar.gz
rm -f /tmp/state-backup.tar.gz
sudo chown -R gh-wa-notifier:gh-wa-notifier /opt/gh-wa-notifier/.state
sudo systemctl start gh-wa-notifier
```

Selama sesi masih valid di HP, restart tidak memerlukan pairing ulang.
Kalau device di-unlink dari HP, pairing ulang wajib.

## Cara kerja notifikasi

Satu siklus (`lib/cycle.mjs`):

1. Baca `seen.json` (id + ETag).
2. `GET /users/{GH_USER}/events?per_page=100` dengan `If-None-Match` bila ada ETag.
3. Respons `304` → selesai tanpa kirim.
4. Normalisasi dan filter jenis event.
5. Run pertama tanpa state → tandai semua id terkirim tanpa mengirim
   (kecuali `BOOTSTRAP_SEND=1`).
6. Buang event yang id-nya sudah dikirim.
7. Format pesan, kirim ke WhatsApp.
8. Simpan `seen.json` hanya setelah kirim sukses.

### Delivery semantics

**At-least-once bersyarat**, bukan exactly-once:

- Kirim dan persist bukan transaksi atomik. Crash setelah kirim sebelum
  menyimpan state bisa menyebabkan satu pesan ganda; event tidak hilang.
- Kegagalan kirim tidak memajukan `seen.json`, jadi dicoba lagi siklus berikutnya.
- Batas sumber data: Events API hanya menyimpan ±90 hari / 300 event terakhir,
  feed bisa terlambat, dan satu poll hanya mengambil halaman pertama (100 event).
  Burst lebih dari 100 event antar-poll bisa melewatkan event lama.

### Latency

Polling tiap 5 menit **tidak** berarti notifikasi tiba dalam 5 menit. Ada tiga
komponen berbeda:

1. Kapan event muncul di Events API GitHub (bisa menit hingga jam).
2. Interval polling (`POLL_INTERVAL_MS`).
3. Waktu connect + kirim WhatsApp (hitungan detik).

## Sumber data: GitHub Events API

```http
GET https://api.github.com/users/{GH_USER}/events?per_page=100
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
User-Agent: gh-wa-notifier
Authorization: Bearer <GH_PAT>
If-None-Match: <etag>
```

Dengan token milik akun yang sama, event dari repo private ikut terlihat.
Rate limit authenticated 5000/jam; ETag membuat respons `304` tetap murah.

Event yang diambil: `PushEvent`, `CreateEvent` (branch/tag),
`PullRequestEvent` (opened/merged/reopened), `ReleaseEvent` (published).
`WatchEvent`, `ForkEvent`, `IssueCommentEvent` diabaikan.

Detail yang mudah terlewat: feed PushEvent biasanya hanya berisi `head` +
`before` tanpa daftar commit, jadi baris menampilkan short SHA dan URL
perbandingan `before...head`.

## Format pesan

- Maksimal 5 baris event; sisanya diringkas `… N aktivitas lain`.
- Push ke repo+branch yang sama digabung dalam satu baris.
- Hanya bold WhatsApp (`*teks*`) dan simbol (•, ↗, …). Tanpa emoji/italic.
- Karakter `*` di teks bebas dinetralkan menjadi `∗`.
- Setiap baris menyertakan link event setelah `↗`.

Contoh:

```text
*namamu* • *3 aktivitas baru*

1. *push* main di *kamu/proyek*: 2 commits ↗ https://github.com/...
2. *PR #12 merged* di *kamu/api*: Tambah rate limit ↗ https://github.com/.../pull/12
3. *release* v1.2.0 di *kamu/web* ↗ https://github.com/.../releases/tag/v1.2.0
```

## State dan keamanan

- `.state/state.sqlite`: kredensial WhatsApp + Signal state (SQLite WAL,
  `state.sqlite-wal`, `state.sqlite-shm`). Permission `0700`/`0600`.
- `.state/seen.json`: id event yang sudah dikirim + ETag.
- `.state/notifier.lock.sqlite`: mencegah dua proses menulis bersamaan.
- `sessionId` (`lt-notifier`) adalah kunci durable; mengubahnya berarti
  membuang kredensial lama.

Model ancaman singkat:

| Aset | Risiko bocor | Mitigasi |
| --- | --- | --- |
| `GH_PAT` | Membaca repo sesuai scope | Minimal scope, `.env` gitignored, tidak di log |
| `state.sqlite` | Menyamar sebagai device WhatsApp | Gitignored, permission ketat, backup terenkripsi |
| Nomor/JID | PII | Dimask di log |
| Isi pesan | Info repo private | Channel dikontrol pemilik |

- Tidak ada token/state di source atau commit.
- `.gitignore`: `.state/`, `*.sqlite*`, `*.gpg`, `*.bin`, `.env` (contoh
  `.env.example` tetap di-commit).
- Kredensial WhatsApp adalah kunci device: siapa pun yang memegangnya bisa
  menyamar. Jangan pernah membagikannya.

## GitHub Actions

Hanya CI (`.github/workflows/ci.yml`) yang berjalan di GitHub Actions:
`npm run check`, `npm test`, dan `npm run lint:md` pada push/PR. Tidak ada
workflow runtime - operasional aplikasi sepenuhnya di server operator.

## Batasan dan risiko

> [!WARNING]
> `zapo-js` bukan API resmi WhatsApp. Nomor berisiko dibatasi atau diblokir.
> Jangan pakai nomor yang kritis.

- Bukan real-time: polling + lag Events API.
- Satu instance per state directory; jangan jalankan dua daemon dengan state sama.
- Channel hanya bisa diposting admin.
- Feed Events API bukan arsip permanen.
- Pagination Events API belum diimplementasikan.
- Docker bukan jalur utama yang diuji.

## Troubleshooting

| Gejala | Penyebab | Solusi |
| --- | --- | --- |
| `konfigurasi tidak valid` | `.env` belum lengkap | isi `GH_PAT`, `GH_USER`, `WA_TARGET_JID` |
| `state sedang dipakai proses lain` | daemon lain masih hidup | hentikan proses itu; cek `.state/notifier.lock.sqlite` |
| `belum ada sesi WhatsApp` | belum pairing | `npm start` (pairing otomatis) |
| `Device di-logout/unlink` | device dihapus dari HP | `npm start` untuk pairing ulang |
| `403 rate_limited_or_forbidden` | rate limit token | tunggu reset, cek scope token |
| Event tidak muncul | lag Events API | tunggu; cek `--dry-run` |
| Crash saat pairing | terminal ditutup sebelum reconnect | ulangi; tunggu sampai "Sesi aktif" |

## Development

```bash
npm test        # node --test (124 test)
npm run check   # syntax semua modul
npm run lint:md
```

Test mencakup config, lock, session, reconnect, poller, daemon, cycle,
pairing (E2E fake server), format, dan dedupe. Tidak ada test yang
mengirim pesan WhatsApp sungguhan atau memakai akun asli.

Struktur:

```text
.
├── .github/workflows/   # ci.yml (test/lint)
├── deploy/              # unit systemd
├── scripts/             # entry point tipis
├── lib/                 # core modular
├── test/
├── .env.example
├── LICENSE
└── package.json
```

## Status verifikasi

| Bagian | Status |
| --- | --- |
| Unit/integration test (124) | lolos lokal |
| Dry-run live Events API | teruji |
| Pairing nyata ke WhatsApp | butuh HP operator |
| Kirim ke channel sungguhan | butuh sesi valid + admin channel |
| Unit systemd | disediakan, belum dieksekusi di environment ini |
| CI Actions | disediakan, belum dijalankan di remote |

## Lisensi

MIT - lihat [LICENSE](LICENSE). Kode bebas dipakai, diubah, dan didistribusikan
dengan tetap menyertakan notice hak cipta.
