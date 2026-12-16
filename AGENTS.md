# AGENTS.md

Notifier aktivitas GitHub → WhatsApp yang dijalankan oleh GitHub Actions.
Library WhatsApp: **zapo.to / `zapo-js`** (implementasi protokol WhatsApp Web untuk Node.js).

## 1. Tujuan
- Mengirim ringkasan aktivitas akun GitHub `LT-SYAII` (push commit, branch/tag
  baru, PR, release) ke WhatsApp.
- Lintas semua repo yang dikerjakan user: cukup satu repo "notifier", tanpa
  memasang workflow di tiap repo.
- Target default: channel WhatsApp `120363428696297330@newsletter`
  (JID channel di `WA_TARGET_JID`). Bisa diganti ke chat pribadi jika perlu.

### Target Channel
- JID berakhiran `@newsletter` adalah **channel**, bukan chat biasa.
- Akun yang sudah pairing (companion device) harus punya izin
  mengirim/administrasi di channel tersebut; kalau tidak, `send` akan gagal
  dan run harus exit non-zero dengan pesan jelas.
- Kirim memakai `client.newsletter.send(jid, content)`; hasilnya
  `{ id }` yang dipakai untuk log/revoke, bukan `client.message.send`.
- Jangan `follow`/`mute`/`edit`/`revoke` channel otomatis; hanya satu arah kirim.

## 2. Sifat Sistem (jujur dari awal)
- **Bukan real-time sempurna**: polling tiap 5 menit (cron minimum GitHub
  Actions, dan bisa telat saat antrean penuh). Relay webhook bisa ditambahkan
  nanti untuk delay ~detik.
- **Satu arah**: bot hanya mengirim; tidak membalas perintah.
- **Best-effort delivery**: dedupe berbasis state; pada kegagalan bisa terjadi
  kiriman ganda (at-least-once), tetapi tidak boleh melewatkan event.

## 3. Stack & Library
| Library | Peran | Catatan |
|---|---|---|
| `zapo-js` | Klien WhatsApp Web (companion device) | Bukan API resmi WhatsApp |
| `@zapo-js/store-sqlite` + `better-sqlite3` | Persistensi kredensial & Signal state | Single-writer |
| `pino` (via `createPinoLogger`) | Logging terstruktur | `pretty: false` di CI |
| `qrcode-terminal` | Render QR untuk `pair.mjs` lokal | Tidak dipakai di Actions |
| `@zapo-js/fake-server` | E2E test tanpa WhatsApp asli | Dev dependency |
| `node:test`, `node:assert`, `fetch` | Test & HTTP | Bawaan Node 22.13+ |

Tidak ada axios, tidak ada framework. Runtime Node 22.13+ ESM (`.mjs`);
`@zapo-js/store-sqlite` memakai `node:sqlite` (butuh Node 22.13+) lewat
`driver: 'auto'`, atau pasang `better-sqlite3` untuk runtime lebih lama.

## 4. Cara Kerja zapo-js (yang wajib dipahami agent)
- zapo meniru WhatsApp Web sebagai **companion device**; pairing sekali
  lewat `auth_qr` (scan) atau `requestPairingCode(nomor)` setelah event
  `auth_pairing_required` / QR pertama. Setelah `auth_paired`, kredensial
  tersimpan di store dan `connect()` berikutnya tidak perlu scan.
- `auth_paired` **bukan akhir pairing**: server mengirim `stream:error` 515,
  client reconnect dan login sebagai registered device, lalu memancarkan
  `connection` open dengan `isNewLogin: true`. Jangan tutup socket sebelum
  event itu (`lib/pairing.mjs`).
- `sessionId` adalah **kunci durable** sesi. Mengubahnya = orphan kredensial.
  Gunakan satu konstanta, mis. `lt-notifier`.
- `disconnect()` = tutup socket, kredensial tetap (dipakai untuk shutdown).
  `logout()` = unlink device di server dan hapus state (JANGAN dipakai di bot).
- Tidak ada auto-reconnect; kita yang menangani event `connection`
  (`status: 'open' | 'close'`, `close.isLogout`). `isLogout: true` berarti
  sesi di-logout → alarm, bukan retry.
- Store SQLite hanya aman satu penulis → satu run Actions pada satu waktu.
- `disconnect()` mem-flush write-behind store; jangan `process.exit()`
  sebelum selesai.
- Untuk use case ini set `history: { enabled: false }` (tidak butuh sinkron
  mailbox) dan biarkan `markOnlineOnConnect` default (`false`).

## 5. Sumber Data: GitHub Events API
- Endpoint: `GET https://api.github.com/users/LT-SYAII/events?per_page=100`.
- Header wajib: `Accept: application/vnd.github+json`,
  `X-GitHub-Api-Version: 2022-11-28`, `User-Agent`, `Authorization: Bearer $GH_PAT`.
- Dengan token milik user yang sama, event dari repo private ikut terlihat.
- Batas feed: ± 90 hari / maksimal 300 event terakhir → cukup untuk polling 5 menit.
- Rate limit authenticated 5000/jam; simpan `ETag` dan kirim `If-None-Match`
  agar respons 304 tidak memakan kuota.
- Event yang diambil (filter di `lib/format.mjs`):
  - `PushEvent` → `payload.ref`, `payload.head`, `payload.before`,
    `payload.commits[]` bila ada. Feed nyata sering tidak mengirim `after`
    maupun daftar commit, jadi fallback ke short SHA `head` dan URL banding
    `before...head` per repo.
  - `CreateEvent` → `payload.ref_type` = `branch` / `tag`.
  - `PullRequestEvent` → `opened`, `closed` + `payload.pull_request.merged`.
  - `ReleaseEvent` → `published`.
  - Abaikan `WatchEvent`, `ForkEvent`, `IssueCommentEvent` (kecuali diminta).

## 6. Arsitektur
Satu repo notifier (public) berisi workflow + script.

```
.github/workflows/notify.yml   # schedule */5m + workflow_dispatch
package.json                  # type: module, scripts
scripts/pair.mjs              # pairing QR/kode + keep-alive (--once untuk keluar)
scripts/notify.mjs            # orkestrasi: fetch -> filter -> connect -> send
scripts/state-crypt.mjs       # seal/open seluruh .state (AES-256-GCM)
lib/github.mjs                # fetch events + filter jenis event
lib/format.mjs                # pure: event -> teks pesan WA
lib/dedupe.mjs                # pure: merge seen-id berbatas ukuran
lib/pairing.mjs               # pure-ish: tunggu paired + reconnect pasca-pairing
lib/connection.mjs            # pure-ish: waiter event connection (bisa cancel)
lib/reconnect.mjs             # pure-ish: backoff keep-alive ala botwa
lib/wa-client.mjs             # WaClient + store sqlite + kirim + disconnect
test/format.test.mjs
test/dedupe.test.mjs
test/pairing.test.mjs
test/connection.test.mjs
test/reconnect.test.mjs
test/wa-client.test.mjs
test/e2e-pairing.test.mjs
test/state-crypt.test.mjs
.state/                       # runtime, TIDAK pernah di-commit (gitignore)
```

## 7. Alur Satu Run (`scripts/notify.mjs`)
1. Restore cache **terenkripsi** (`.state-cache`, `restore-keys: wa-state-v2-`),
   dekripsi + validasi ke `.state/` dengan `scripts/state-crypt.mjs`.
   Gagal dekripsi = berhenti (jangan lanjut dengan state kosong).
   Jika cache kosong → unduh seed terenkripsi dari release asset dan dekripsi
   dengan `WA_STATE_PASSPHRASE`; jika itu juga gagal → keluar dengan pesan jelas
   "perlu pairing ulang".
2. Fetch events (`lib/github.mjs`), simpan ETag baru.
3. Filter event menarik, buang id yang sudah ada di `seen.json`
   (`lib/dedupe.mjs`).
4. Tidak ada event baru → selesai tanpa connect ke WhatsApp (hemat waktu & risiko).
5. `client.connect()` (timeout socket internal library), lalu tunggu event
   `connection` open dengan batas ± 60 detik; retry berbackoff maks 3x selama
   `isLogout` false.
6. Tunggu `connection` status `open`; target JID = `WA_TARGET_JID`
   (default `120363428696297330@newsletter`).
7. Kirim satu pesan ringkas lewat `client.newsletter.send(jid, teks)` untuk
   JID `@newsletter` (atau `client.message.send` untuk chat pribadi), catat
   `{ id }` hasil kirim untuk log.
8. Update `seen.json` **hanya setelah kirim sukses**, lalu
   `client.disconnect()` + `store.destroy()` di `finally` (flush + checkpoint).
9. Enkripsi seluruh `.state` ke `.state-cache/state.bin` lalu simpan cache
   dengan key unik `wa-state-v2-${{ github.run_id }}-${{ github.run_attempt }}`
   (cache immutable, jadi key harus baru tiap run). Cache tidak boleh berisi
   plaintext.
10. Exit code non-zero bila fetch/kirim gagal supaya run terlihat merah.

Workflow wajib:
```yaml
concurrency:
  group: wa-notify
  cancel-in-progress: false
```
Dua run paralel bisa merusak SQLite (single-writer rule).

## 8. Persistensi Sesi WhatsApp (bagian paling rapuh)
- **Pairing sekali, interaktif**, di mesin lokal/server ini:
  `npm run pair` → scan QR (WhatsApp → Linked devices) atau pairing code
  8 digit (nomor format internasional, tanpa `+`). Jangan pernah pairing dari Actions.
- `pair.mjs` menulis `.state/state.sqlite` dengan `sessionId` yang sama seperti produksi.
- Setelah pairing/batal, `pair.mjs` memanggil `client.disconnect()` lalu
  `store.destroy()`: SQLite men-checkpoint WAL ke `state.sqlite` saat koneksi
  terakhir ditutup. Tanpa itu, kredensial terbaru bisa hanya ada di
  `state.sqlite-wal` dan seed (yang hanya mengenkripsi `state.sqlite`) kosong.
- Bila sesi sudah terdaftar, `pair.mjs` melewati prompt nomor
  (`loadOrCreateCredentials()` + `getState().registered`, pola botwa).
- Setelah sesi aktif, `pair.mjs` tetap hidup seperti botwa dan reconnect
  berbackoff (`lib/reconnect.mjs`, maks 8 percobaan, 2-30 detik) untuk close
  non-fatal. `--once` membuatnya keluar setelah pairing/sesi aktif.
  Ctrl+C memanggil `disconnect()` + `store.destroy()`.
- Seed awal: `.state/state.sqlite` dienkripsi (gpg symmetric, passphrase
  di secret `WA_STATE_PASSPHRASE`) dan disimpan sebagai release asset.
  Karena repo ini public, passphrase harus kuat. Workflow mengunduhnya hanya
  bila cache kosong.
- Actions cache menyimpan state antar run, tetapi bisa hilang (eviction,
  tidak diakses lama) → bot berhenti sampai re-pair. Dokumentasikan di README.
- Cache Actions **hanya ciphertext**: `scripts/state-crypt.mjs seal` membuat tar
  seluruh `.state` lalu enkripsi AES-256-GCM (scrypt dari
  `WA_STATE_PASSPHRASE`). Restore memakai `open` yang memvalidasi magic, auth
  tag, isi tar, dan keberadaan `state.sqlite` sebelum mengganti `.state`.
  Jangan pernah menyimpan `.state` plaintext di cache/artifact.
- Key cache memakai prefix `wa-state-v2-`. Cache plaintext lama (`wa-state-`)
  tidak didekripsi; hapus manual bila ada.
- `connection` close dengan `isLogout: true` → buka issue/notifikasi alarm,
  jangan retry. Kredential sudah tidak valid.
- Fallback bila sesi sering putus karena IP datacenter: jalankan sender di
  server ini sebagai service systemd; Actions hanya polling lalu memicu sender.

## 9. Format Pesan
- Maksimal 3–5 event per pesan; push ke repo+branch yang sama digabung.
- Hanya bold WhatsApp (`*teks*`) + simbol (•, ↗, …). Tanpa emoji, italic,
  strikethrough, atau monospace. Karakter `*` pada teks bebas dinetralkan.
- Setiap baris menyertakan link event (compare commit, PR, release) setelah `↗`.
- Contoh:
  `*LT-SYAII* • *3 aktivitas baru*`
  `1. *push* main di *sya/portofolio*: 2 commits "fix nav" ↗ https://github.com/...`
  `2. *PR #12 merged* di *sya/api*: Tambah rate limit ↗ https://github.com/.../pull/12`
  `3. *branch baru* feat/login di *sya/web* ↗ https://github.com/sya/web`
- Tidak ada nomor telepon/JID mentah di pesan atau log (mask `62812…`).

## 10. Secrets & Variabel
| Nama | Isi |
|---|---|
| `GH_PAT` | Token baca events user (classic PAT `read:user` cukup; minimal privilege) |
| `WA_STATE_PASSPHRASE` | Passphrase dekripsi seed state |
| `WA_TARGET_JID` | JID tujuan; default `120363428696297330@newsletter` (channel) |

Tidak ada token, nomor, atau state mentah di kode/commit. Workflow memakai
`::add-mask::` untuk nilai sensitif bila dicetak.

## 11. Konvensi Kode & Test
- Fungsi murni (`format`, `dedupe`) dipisah dari I/O dan **wajib** punya unit test.
- ID event GitHub selalu diperlakukan sebagai **string** (hindari precision loss).
- Retry/backoff hanya untuk error transien terbukti (429/5xx, timeout), berbatas.
- Error keluarkan struktur jelas: `{ code, status, url, body }`.
- Log tanpa PII; level `info` di CI. Log operasional memakai prefix scope
  (`[github]`, `[dedupe]`, `[event]`, `[wa]`, `[state]`, …), JID selalu dimask,
  dan tidak pernah mencetak token/kredensial.
- E2E pairing wajib lewat `@zapo-js/fake-server` (dev dependency), bukan akun asli:
  `test/e2e-pairing.test.mjs` memverifikasi pair-success, 515, dan reconnect
  `isNewLogin` tanpa risiko ban.
- `.gitignore`: `.state/`, `*.sqlite`, `.env`, `node_modules/`.
- `@zapo-js/store-sqlite` memakai `driver: 'auto'`: `better-sqlite3` bila
  terpasang, jika tidak `node:sqlite` (butuh Node 22.13+ / Bun 1.4+).

## 12. Biaya & Batasan Operasional
- Repo public: menit Actions gratis. Kalau dijadikan private, 288 run/hari
  akan melewati kuota gratis.
- Cron Actions sering telat 1–10 menit saat beban tinggi.
- Handshake WhatsApp tiap run menambah beberapa detik latency.

## 13. Perintah
```bash
npm install
npm start                    # pairing interaktif sekali (nomor via readline / QR)
npm test                     # node --test test/
npm run notify -- --dry-run  # cetak pesan tanpa kirim
gh workflow run notify.yml && gh run watch
```

## 14. Definisi Selesai (DoD)
- `npm test` hijau dan `--dry-run` menghasilkan pesan yang benar.
- Satu run Actions terverifikasi mengirim tepat satu pesan WhatsApp.
- Tidak ada secret/state yang bocor ke log atau git.
- Re-pair terdokumentasi dan alarm `isLogout` berfungsi.

## 15. Aturan untuk Agent
- Bukti dulu, klaim belakangan: jangan bilang "jalan" tanpa tes hijau atau run
  Actions yang terverifikasi.
- Jangan hardcode kredensial; selalu via env/secret.
- Jangan pernah menjalankan pairing/scan QR dari Actions, dan jangan pernah
  memanggil `logout()` dari kode bot.
- Jangan memasang workflow di repo lain tanpa instruksi eksplisit user.
- Utamakan slice vertikal kecil yang terverifikasi end-to-end sebelum menambah fitur.
