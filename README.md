<p align="center">
  <img src="assets/icon.svg" width="112" alt="gh-wa-notifier icon" />
</p>

<h1 align="center">gh-wa-notifier</h1>

<p align="center">
  Kirim aktivitas GitHub kamu ke channel WhatsApp, otomatis, dari semua repo.
</p>

<p align="center">
  <a href="https://github.com/LT-SYAII/gh-wa-notifier/actions/workflows/notify.yml"><img alt="notify workflow" src="https://github.com/LT-SYAII/gh-wa-notifier/actions/workflows/notify.yml/badge.svg" /></a>
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D22.13.0-339933?logo=nodedotjs&logoColor=white" />
  <img alt="whatsapp" src="https://img.shields.io/badge/output-WhatsApp%20Channel-25D366?logo=whatsapp&logoColor=white" />
  <img alt="zapo-js" src="https://img.shields.io/badge/wa-zapo--js-7c3aed" />
  <img alt="github actions" src="https://img.shields.io/badge/ci-GitHub%20Actions-2088FF?logo=githubactions&logoColor=white" />
  <img alt="public" src="https://img.shields.io/badge/repo-public-2ea44f?logo=github" />
</p>

---

## Daftar isi

- [Apa ini](#apa-ini)
- [Fitur](#fitur)
- [Arsitektur](#arsitektur)
- [Cara kerja satu run](#cara-kerja-satu-run)
- [Sumber data: GitHub Events API](#sumber-data-github-events-api)
- [Klien WhatsApp: zapo-js](#klien-whatsapp-zapo-js)
- [Format pesan](#format-pesan)
- [State, dedupe, dan cache](#state-dedupe-dan-cache)
- [Struktur repo](#struktur-repo)
- [Konfigurasi](#konfigurasi)
- [Batas dan konstanta](#batas-dan-konstanta)
- [Setup](#setup)
- [Menjalankan lokal](#menjalankan-lokal)
- [GitHub Actions](#github-actions)
- [Keputusan desain](#keputusan-desain)
- [Keamanan dan privasi](#keamanan-dan-privasi)
- [Batasan dan risiko](#batasan-dan-risiko)
- [Biaya dan kuota](#biaya-dan-kuota)
- [Performa](#performa)
- [Testing](#testing)
- [Troubleshooting](#troubleshooting)
- [Roadmap](#roadmap)
- [Development dan kontribusi](#development-dan-kontribusi)
- [Glossary](#glossary)
- [Referensi](#referensi)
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
| Tanpa dependency runtime berat | Hanya zapo-js, store SQLite, dan pino |

## Arsitektur

```mermaid
flowchart LR
  subgraph GH[GitHub]
    A[Actions cron */5] --> B[scripts/notify.mjs]
    C[(Events API)]
  end
  B --> C
  B --> D{filter + dedupe}
  D -- tidak ada event baru --> E[selesai tanpa connect WA]
  D -- ada event baru --> F[zapo-js connect]
  F --> G[newsletter.send]
  G --> H[(Channel WhatsApp)]
  F --> I[disconnect + flush]
  I --> J[(seen.json + cache terenkripsi)]
```

Komponen dan tanggung jawab:

| Komponen | Tanggung jawab |
| --- | --- |
| `notify.mjs` | Orkestrasi, urutan langkah, exit code, `--dry-run` |
| `github.mjs` | HTTP ke Events API, ETag, error terstruktur |
| `format.mjs` | Normalisasi event dan rendering pesan (pure) |
| `dedupe.mjs` | Parse/serialize state dan operasi himpunan id (pure) |
| `wa-client.mjs` | Konstruksi store SQLite dan `WaClient` |
| `pair.mjs` | Pairing interaktif sekali (readline / QR) |
| `notify.yml` | Jadwal, concurrency, cache restore/save, seed state |

## Cara kerja satu run

```mermaid
sequenceDiagram
  autonumber
  participant A as Actions
  participant N as notify.mjs
  participant G as GitHub API
  participant W as WhatsApp (zapo-js)
  A->>N: node scripts/notify.mjs
  N->>N: baca .state/seen.json
  N->>G: GET /users/LT-SYAII/events (If-None-Match)
  G-->>N: 200 events | 304 not modified
  N->>N: normalisasi + filter + dedupe
  alt tidak ada event baru
    N-->>A: selesai (tanpa connect WA)
  else ada event baru
    N->>W: connect()
    W-->>N: connection open
    N->>W: newsletter.send(jid, teks)
    W-->>N: { id }
    N->>W: disconnect()
    N->>N: tulis seen.json
    N-->>A: exit 0
  end
```

Urutan detail:

1. Restore cache terenkripsi, dekripsi + validasi `.state/` (gagal = berhenti), atau seed terenkripsi dari release.
2. Fetch event GitHub (dengan `If-None-Match` bila ada ETag).
3. Normalisasi dan filter jenis event.
4. Buang event yang id-nya sudah ada di `.state/seen.json`.
5. Kalau kosong: tulis ETag baru, selesai tanpa membuka koneksi WhatsApp.
6. Kalau ada: connect, tunggu `open`, kirim satu pesan ke channel, `disconnect`.
7. Update `seen.json` hanya setelah kirim sukses, lalu enkripsi `.state` dan simpan cache dengan key baru.
8. Exit code non-zero bila fetch/kirim gagal agar run terlihat merah.

## Sumber data: GitHub Events API

Request yang dikirim `lib/github.mjs`:

```text
GET https://api.github.com/users/LT-SYAII/events?per_page=100
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
User-Agent: gh-wa-notifier
Authorization: Bearer <GH_PAT>
```

Catatan:

- Dengan token milik akun yang sama, event dari repo **private** ikut terlihat.
- Feed menyimpan sekitar **90 hari / maksimal 300 event** terakhir. Polling
  5 menit jauh di bawah kapasitas itu.
- Rate limit authenticated 5000/jam. ETag membuat respons `304` tidak dihitung
  sebagai pemakaian penuh.

Pemetaan event:

| Event GitHub | Diambil? | Field penting | Baris pesan |
| --- | --- | --- | --- |
| `PushEvent` | ya | `payload.ref`, `before`, `head`, `commits[]`, `size` | `*push* <branch> di *<repo>*: N commits "msg" ↗ <compare>` |
| `PushEvent` (tag) | ya | `payload.ref` = `refs/tags/*` | `*tag* <tag> di *<repo>* ↗ <compare>` |
| `CreateEvent` | ya, hanya `branch`/`tag` | `payload.ref_type`, `payload.ref` | `*branch baru* <ref> di *<repo>* ↗ <repo>` |
| `PullRequestEvent` | ya, `opened`/`reopened`/`closed`+merged | `payload.action`, `payload.pull_request` | `*PR #N merged* di *<repo>*: <judul> ↗ <pr>` |
| `ReleaseEvent` | ya, hanya `published` | `payload.release.tag_name` | `*release* <tag> di *<repo>* ↗ <release>` |
| `WatchEvent`, `ForkEvent`, `IssueCommentEvent`, dll | tidak | - | - |

Detail yang mudah terlewat:

- PR yang `closed` tanpa merge **dibuang** (bukan aktivitas yang ingin diumumkan).
- Feed PushEvent biasanya hanya berisi `head` + `before` tanpa daftar commit;
  karena itu baris menampilkan short SHA bila jumlah commit tidak diketahui.
- Link compare dibangun dari `before...head`; bila salah satu tidak ada,
  fallback ke halaman repo.

## Klien WhatsApp: zapo-js

Poin penting yang membentuk desain:

- zapo bertindak sebagai **companion device** (seperti WhatsApp Web), bukan
  bot API resmi.
- Pairing dilakukan sekali lewat `auth_qr` (scan) atau kode 8 digit
  (`requestPairingCode`). Setelah `auth_paired`, kredensial disimpan di store
  dan `connect()` berikutnya tidak perlu pairing.
- `auth_paired` **bukan akhir pairing**: server mengirim `stream:error` 515,
  lalu library reconnect dan login sebagai registered device. `pair.mjs`
  menunggu event `connection` `open` dengan `isNewLogin: true` sebelum
  `disconnect()`. Menutup socket lebih awal membatalkan restart itu dan
  device bisa terdaftar tanpa key-index lalu dihapus WhatsApp.
- `sessionId` (`lt-notifier`) adalah kunci durable. Mengubahnya = membuang
  kredensial lama.
- `disconnect()` menutup socket, mem-flush write-behind, dan **mempertahankan**
  kredensial. `logout()` menghapus device dari akun dan menghapus state; bot
  tidak pernah memanggilnya.
- Tidak ada auto-reconnect. Event `connection` (`open`/`close`) ditangani
  sendiri; `close.isLogout === true` berarti harus pairing ulang.
- Channel dikirimi lewat `client.newsletter.send(jid, content)`, bukan
  `client.message.send` (itu untuk chat pribadi/grup).
- `history: { enabled: false }` karena bot tidak butuh sinkron mailbox, dan
  `markOnlineOnConnect` default `false` agar bot tidak terlihat online.

Domain store yang dipakai:

| Domain | Provider |
| --- | --- |
| `auth`, `signal`, `preKey`, `session`, `identity`, `senderKey`, `appState`, `privacyToken` | SQLite |
| `messages`, `threads`, `contacts` | none (arsip mailbox dimatikan) |

## Format pesan

Contoh nyata output `lib/format.mjs`:

```text
*LT-SYAII* • *3 aktivitas baru*

1. *push* main di *LT-SYAII/portofolio*: 2 commits "fix: nav rusak" ↗ https://github.com/LT-SYAII/portofolio/compare/aaa111...bbb222
2. *PR #12 merged* di *LT-SYAII/api*: Tambah rate limit ↗ https://github.com/LT-SYAII/api/pull/12
3. *branch baru* feat/login di *LT-SYAII/web* ↗ https://github.com/LT-SYAII/web
```

Spesifikasi:

| Aturan | Nilai |
| --- | --- |
| Formatting | hanya bold WhatsApp `*teks*` |
| Simbol | `•` header, `↗` sebelum link, `…` ringkasan sisa |
| Emoji | tidak ada |
| Baris per pesan | maksimal 5 event |
| Pesan sisa | `… *N* aktivitas lain` |
| Escaping | `*` pada teks dinamis diganti `∗` |
| Link | setiap baris event menyertakan URL |
| Panjang commit message | 60 karakter (57 + `...`) |
| Panjang judul PR | 70 karakter |

Algoritma `collapseEvents`:

1. Iterasi event berurutan (terbaru dulu).
2. Untuk `push`, kunci = `repo + branch + isTag`.
3. Push dengan kunci sama digabung: `commitCount` dijumlahkan, pesan commit
   terakhir dipertahankan.
4. Jenis event lain tidak digabung.

Contoh: 3 push berturut-turut ke `contoh/proyek@main` menjadi satu baris
`*push* main di *contoh/proyek*: d22c56a ↗ ...`.

## State, dedupe, dan cache

Skema `.state/seen.json`:

```json
{
  "ids": ["12345678901", "12345678902"],
  "etag": "W/\"a1b2c3\""
}
```

- `ids` dibatasi **1000** id terbaru untuk membatasi ukuran state.
- `parseState` toleran: file rusak/kosong dianggap state kosong (lebih baik
  kirim ulang daripada crash dan kehilangan event).
- `etag` disimpan agar fetch berikutnya bisa `304`.

Siklus hidup state sesi WhatsApp:

```mermaid
stateDiagram-v2
  [*] --> BelumPaired: .state kosong
  BelumPaired --> Paired: npm start + scan QR/kode
  Paired --> Aktif: cache Actions / seed release
  Aktif --> Aktif: tiap run (restore, pakai, save key baru)
  Aktif --> Hilang: cache eviction
  Hilang --> Aktif: seed terenkripsi diunduh
  Hilang --> BelumPaired: seed tidak ada
  Aktif --> BelumPaired: isLogout (device di-unlink)
```

Semantik pengiriman: **at-least-once bersyarat**. State diperbarui setelah
kirim sukses, jadi kegagalan di tengah bisa menyebabkan kiriman ganda, tetapi
tidak kehilangan event yang sudah berhasil diambil dan diproses. Batasnya:
Events API hanya menyimpan ±90 hari/300 event, feed bisa terlambat, dan satu
poll hanya mengambil halaman pertama (lihat bagian Batasan).

Cache Actions **hanya menyimpan ciphertext**: seluruh direktori `.state`
diarsipkan lalu dienkripsi AES-256-GCM (scrypt dari `WA_STATE_PASSPHRASE`)
oleh `scripts/state-crypt.mjs` sebelum `actions/cache/save`. Saat restore,
arsip didekripsi dan divalidasi dulu; kalau gagal, workflow berhenti dan tidak
menimpa state dengan direktori kosong. Key cache memakai prefix `wa-state-v2-`
supaya cache plaintext versi lama tidak pernah didekripsi. Bila repo pernah
punya cache `wa-state-` lama, hapus manual (`gh cache delete --all`).

## Struktur repo

```text
.
├── .github/workflows/notify.yml   # cron + manual, concurrency 1
├── assets/icon.svg               # icon repo
├── scripts/
│   ├── notify.mjs                # orkestrasi utama (--dry-run)
│   ├── pair.mjs                  # pairing + jaga sesi (readline / QR / --once)
│   └── state-crypt.mjs           # seal/open seluruh .state (AES-256-GCM)
├── lib/
│   ├── wa-client.mjs             # store SQLite + WaClient
│   ├── pairing.mjs               # wait auth_paired / reconnect pasca-pairing
│   ├── connection.mjs            # waiter event connection + daftar reason fatal
│   ├── reconnect.mjs             # backoff keep-alive ala botwa
│   ├── github.mjs                # Events API + ETag + error terstruktur
│   ├── format.mjs                # event -> teks pesan (pure)
│   └── dedupe.mjs                # state seen-id (pure)
├── test/
│   ├── format.test.mjs
│   ├── dedupe.test.mjs
│   ├── pairing.test.mjs
│   ├── connection.test.mjs
│   ├── reconnect.test.mjs
│   ├── wa-client.test.mjs
│   ├── state-crypt.test.mjs
│   └── e2e-pairing.test.mjs
├── AGENTS.md                     # kontrak kerja untuk agent
├── README.md
└── package.json
```

## Konfigurasi

Environment variable:

| Nama | Dipakai di | Default | Keterangan |
| --- | --- | --- | --- |
| `GH_PAT` | notify | wajib | Token GitHub untuk Events API |
| `GH_USER` | notify | `LT-SYAII` | Akun yang dipantau |
| `WA_TARGET_JID` | notify | `120363428696297330@newsletter` | Tujuan kirim; `@newsletter` memakai `newsletter.send`, selain itu `message.send` |
| `WA_LOG_LEVEL` | notify | `info` | Level logger pino |
| `WA_STATE_DIR` | semua | `.state` | Lokasi state (berguna untuk preview terisolasi) |
| `PAIR_PHONE` | pair | - | Nomor untuk pairing code, melewati prompt readline |
| `BOOTSTRAP_SEND` | notify | - | `1` = kirim semua event lama pada run pertama |

| `WA_STATE_PASSPHRASE` | semua | wajib di Actions | Passphrase enkripsi seed release **dan** cache state |

Secrets Actions: `GH_PAT`, `WA_STATE_PASSPHRASE`.
Variable Actions: `WA_TARGET_JID` (opsional).

### Log terminal

Setiap langkah run tercetak dengan prefix scope, tanpa secret atau JID mentah:
`[config]`, `[state]`, `[github]`, `[filter]`, `[dedupe]`, `[event]`,
`[format]`, `[wa]`, `[bootstrap]`, `[dry-run]`.

```text
2026-… [config] user=LT-SYAII target=12036342…@newsletter dryRun=false state=/root/github-action/.state
2026-… [config] trigger=schedule run=123456789 bootstrapSend=false
2026-… [state] 412 id tersimpan, etag ada
2026-… [github] GET /users/LT-SYAII/events?per_page=100 (if-none-match)
2026-… [github] 200 OK (612.4ms) - 100 event mentah rate=4987/5000
2026-… [filter] 92 menarik dari 100 mentah (push=40 create=8 pullrequest=5 release=2)
2026-… [dedupe] 1 baru dari 92 menarik (412 id tersimpan)
2026-… [event] + PushEvent · LT-SYAII/gh-wa-notifier · id=3027… · https://github.com/...
2026-… [format] 214 karakter, 3 baris
2026-… [wa] connect percobaan 1/3…
2026-… [wa] connection open (isNewLogin=false)
2026-… [wa] terhubung sebagai 6289…@s.whatsapp.net (2345.1ms)
2026-… [wa] kirim 214 karakter ke 12036342…@newsletter via newsletter.send
2026-… [wa] terkirim id=... attempts=1 (890.2ms)
2026-… [wa] disconnect selesai (kredensial tetap tersimpan)
2026-… [state] store ditutup, /root/github-action/.state/state.sqlite ter-checkpoint
2026-… [state] 413 id tersimpan, etag diperbarui
```

Log library zapo (pino) mengikuti `WA_LOG_LEVEL`; set `debug` untuk detail
protokol. Di GitHub Actions semua baris di atas muncul di log run.

## Batas dan konstanta

| Konstanta | Nilai | Lokasi |
| --- | --- | --- |
| Event per pesan | 5 | `MAX_SHOWN` di `format.mjs` |
| Id yang disimpan | 1000 | `DEFAULT_LIMIT` di `dedupe.mjs` |
| Event per fetch | 100 | `perPage` di `github.mjs` |
| Timeout menunggu `connection` open | 60 detik | `CONNECT_TIMEOUT_MS` di `notify.mjs` |
| Timeout pairing | 10 menit | `PAIR_TIMEOUT_MS` di `pair.mjs` |
| Timeout reconnect pasca-pairing | 60 detik | `POST_PAIR_TIMEOUT_MS` di `pair.mjs` |
| Reconnect keep-alive | maks 8 percobaan, 2-30 detik | `lib/reconnect.mjs` |
| Timeout job Actions | 10 menit | `notify.yml` |
| Interval cron minimum | 5 menit | batas GitHub |

## Setup

### 1. Install

```bash
npm install
```

### 2. Pairing WhatsApp (sekali)

```bash
npm start
```

Prompt readline meminta nomor WhatsApp **hanya bila belum ada sesi tersimpan**:

- isi nomor (contoh `628123456789`) → kode 8 digit ditampilkan;
- kosongkan → QR ditampilkan untuk scan (WhatsApp → Perangkat tertaut).

Bila `.state/state.sqlite` sudah berisi sesi terdaftar, nomor tidak ditanya
lagi; script connect lalu mencetak "Sesi tersimpan aktif sebagai …".

Setelah sesi aktif, `npm start` **tetap berjalan** seperti botwa: koneksi
dijaga, dan bila terputus sementara ia reconnect berbackoff (maks 8 percobaan,
delay 2-30 detik). Keluar dengan Ctrl+C. Untuk mode sekali jalan:

```bash
npm start -- --once
```

Non-interaktif:

```bash
PAIR_PHONE=628123456789 npm run pair
```

Akun yang di-pair harus **admin channel** target. State tersimpan di
`.state/state.sqlite` (gitignored).

> [!IMPORTANT]
> Setelah memasukkan kode/scan QR, jangan tutup terminal saat muncul
> "Berhasil pairing". Proses masih menunggu reconnect pasca-pairing dan baru
> selesai saat mencetak "Sesi aktif sebagai …". Menutup lebih awal membuat
> device terdaftar tanpa key-index dan bisa dihapus WhatsApp. Setelah itu
> proses tetap hidup sampai Ctrl+C.

Untuk seed state, hentikan dulu dengan Ctrl+C (bukan kill paksa) agar
`disconnect()` dan checkpoint WAL selesai.

### 3. Seed state untuk Actions

Jalankan setelah proses pairing selesai: script menutup store sehingga WAL
di-checkpoint ke `state.sqlite`. Menyalin/mengenkripsi saat proses masih
berjalan bisa menghasilkan seed yang kehilangan kredensial terbaru.

```bash
gpg --batch --yes --symmetric --cipher-algo AES256 \
  -o state.sqlite.gpg .state/state.sqlite
gh release create wa-state state.sqlite.gpg \
  --title "WhatsApp state seed" --notes "state terenkripsi"
```

Workflow mengunduh `state.sqlite.gpg` dari release tag `wa-state` dan
mendekripsinya hanya bila cache kosong.

### 4. Secrets dan variables

```bash
gh secret set GH_PAT
gh secret set WA_STATE_PASSPHRASE
gh variable set WA_TARGET_JID --body "120363428696297330@newsletter"  # opsional
```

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

# preview seolah event tertentu sudah terkirim
WA_STATE_DIR=/tmp/opencode/wa-state GH_PAT="$(gh auth token)" npm run notify -- --dry-run
```

## GitHub Actions

Workflow `.github/workflows/notify.yml`:

| Aspek | Nilai |
| --- | --- |
| Trigger | `schedule` (`*/5 * * * *`) + `workflow_dispatch` |
| Runner | `ubuntu-latest`, Node 22, `npm ci` |
| Permission | `contents: read` |
| Concurrency | grup `wa-notify`, `cancel-in-progress: false` |
| Cache restore | `restore-keys: wa-state-v2-` (isi: ciphertext) |
| Cache save | key unik `wa-state-v2-${{ github.run_id }}-${{ github.run_attempt }}` (cache immutable) |
| Enkripsi cache | AES-256-GCM + scrypt, passphrase `WA_STATE_PASSPHRASE`, seluruh direktori `.state` |
| Seed fallback | unduh release `wa-state`, dekripsi GPG |
| Timeout | 10 menit |

> [!NOTE]
> Cron GitHub Actions minimum 5 menit dan bisa telat 1-10 menit saat beban
> tinggi. Ini polling, bukan webhook real-time.

## Keputusan desain

| Keputusan | Alternatif | Alasan dipilih |
| --- | --- | --- |
| Events API akun | Webhook per repo | Satu titik, semua repo, tanpa instalasi di tiap repo |
| Polling 5 menit | Webhook relay | Tidak butuh server tambahan; relay bisa ditambah nanti |
| SQLite | Postgres/Redis | Satu proses, satu host, tanpa infra |
| Cache + seed terenkripsi | Simpan state di repo | Cache bisa hilang; seed memulihkan tanpa pairing |
| At-least-once | Exactly-once | Idempoten lebih murah daripada koordinasi transaksi |
| Fungsi murni terpisah | Semua di satu file | Bisa dites tanpa jaringan/WhatsApp |
| Satu pesan ringkas | Satu pesan per event | Tidak spam, hemat koneksi |

## Keamanan dan privasi

Model ancaman singkat:

| Aset | Risiko bila bocor | Mitigasi |
| --- | --- | --- |
| `GH_PAT` | Membaca repo sesuai scope | Minimal scope, simpan di secrets, tidak pernah di log |
| `state.sqlite` | Menyamar sebagai device WhatsApp | Gitignored, seed dienkripsi GPG, cache Actions hanya ciphertext (AES-256-GCM), passphrase di secret |
| Nomor/JID | PII | Dimask di log, tidak ditulis ke pesan |
| Isi pesan | Info repo private | Target channel dikontrol pemilik |

- Tidak ada token, nomor, atau state mentah di kode/commit.
- `.gitignore`: `.state/`, `*.sqlite`, `*.sqlite-*`, `*.gpg`, `.env*`, `coverage/`, `*.log`.
- Kredensial WhatsApp (`WaAuthCredentials`) adalah kunci device: siapa pun yang
  memegangnya bisa menyamar. Perlakukan seperti password.
- Cache Actions tidak pernah berisi `.state` plaintext: yang disimpan hanya
  arsip tar terenkripsi. Cache plaintext versi lama (prefix `wa-state-`) harus
  dihapus manual.
- Repo bersifat public. Karena itu state WhatsApp tidak pernah disimpan
  plaintext di cache/artifact: cache berisi ciphertext dan seed release
  dienkripsi GPG.
- Log memakai level pino tanpa mencetak kredensial.

## Batasan dan risiko

> [!WARNING]
> `zapo-js` bukan API resmi WhatsApp. Nomor berisiko dibatasi atau diblokir.
> Jangan pakai nomor yang kritis.

- **Bukan real-time**: delay realistis 5-15 menit.
- **IP datacenter Actions**: peluang sesi di-logout lebih tinggi.
- **Cache bisa hilang**: butuh seed ulang atau re-pair.
- **Channel**: hanya admin yang bisa posting.
- **Feed 90 hari/300 event**: bukan arsip permanen.
- **Fallback**: bila sesi sering putus, jalankan sender di server persisten
  (systemd), Actions cukup polling lalu memicu sender.

## Biaya dan kuota

- Cron 5 menit = **288 run/hari**.
- Repo public: menit Actions untuk workflow di repo ini gratis. Kalau repo
  dijadikan private, 288 run/hari (≈ 8.600 menit/bulan) akan melewati kuota
  gratis dan bisa berbiaya.
- Run tanpa event baru tetap membayar waktu checkout + fetch, tetapi tidak
  membuka WhatsApp.
- Kuota cache Actions dibatasi (per repo); state sesi kecil (SQLite tunggal).

## Performa

- Fetch event: satu request HTTP, biasanya di bawah 1 detik.
- Connect WhatsApp: handshake beberapa detik (Noise + Signal setup).
- Kirim: satu stanza pesan, menunggu ACK server.
- Total run yang mengirim: hitungan detik, jauh di bawah timeout 10 menit.

## Testing

```bash
npm test      # node --test, 50 test (termasuk E2E fake-server)
npm run check # syntax check script
npm run lint:md
```

| Lapisan | Cara diuji |
| --- | --- |
| `format.mjs` | Unit test untuk semua jenis event, collapse, batas 5 baris, escaping, tanpa emoji |
| `dedupe.mjs` | Unit test untuk split, merge, limit, file rusak, round-trip |
| `pairing.mjs` | Unit test EventEmitter untuk auth_paired, close 515, close fatal, dan syarat `isNewLogin` |
| `connection.mjs` | Unit test open/close/timeout/cancel dan backoff tanpa koneksi WhatsApp |
| `reconnect.mjs` | Unit test backoff, reset saat open, fatal/logout, batas percobaan, stop |
| `e2e-pairing.test.mjs` | E2E `@zapo-js/fake-server`: Noise, pair-device/success, 515, reconnect `isNewLogin`, kredensial tetap setelah disconnect |
| `github.mjs` | Diuji live lewat `--dry-run` dengan token asli (bukan mock) |
| `notify.mjs` | Jalur fetch + format + bootstrap diverifikasi lewat `--dry-run` |
| `wa-client.mjs` | Unit smoke: store SQLite, sessionId, `newsletter.send`/`message.send` tersedia |
| Pengiriman sungguhan | Belum; butuh pairing dari HP |

E2E pairing memakai `@zapo-js/fake-server` (dev dependency): protokol Noise/Signal
sungguhan, tanpa akun WhatsApp asli dan tanpa risiko ban. Pengiriman ke channel
sungguhan tetap butuh pairing dari HP.

## Troubleshooting

| Gejala | Penyebab umum | Solusi |
| --- | --- | --- |
| `GH_PAT belum diset` | secret/env tidak ada | set `GH_PAT` |
| `LOGOUT terdeteksi` | device di-unlink dari HP | pairing ulang `npm start` |
| Device tertaut lalu hilang | socket ditutup sebelum reconnect pasca-pairing | pakai `pair.mjs` terbaru; tunggu sampai reconnect selesai |
| `Tidak ada state WhatsApp` | cache kosong, seed hilang | upload seed atau pairing ulang |
| `403 rate_limited_or_forbidden` | rate limit token | tunggu reset, cek token |
| `timeout 60000ms menunggu koneksi` | jaringan/WhatsApp lambat | ulangi, cek koneksi |
| Pesan tidak terkirim ke channel | akun bukan admin | jadikan admin channel |
| Channel tidak menerima pesan | JID salah | cek `WA_TARGET_JID` (akhiran `@newsletter`) |
| Bold tidak ter-render | teks berisi `*` liar | sudah dinetralkan otomatis; cek perubahan manual |

## Roadmap

- [ ] Webhook relay (Cloudflare Worker) → `repository_dispatch` untuk delay detik
- [ ] Digest mode (ringkasan harian selain per-event)
- [ ] Quiet hours / jadwal kirim
- [ ] Filter per repo atau label
- [ ] Retry berbackoff eksplisit untuk 429/5xx
- [x] Test E2E dengan `@zapo-js/fake-server`
- [ ] Fallback sender systemd di server persisten

## Development dan kontribusi

```bash
npm install
npm test
npm run lint:md
GH_PAT="$(gh auth token)" npm run notify -- --dry-run
```

Konvensi:

- Node 22.13+ ESM (`.mjs`), tanpa framework. `node:sqlite` dipakai lewat
  `driver: 'auto'`; di Node lebih lama pasang `better-sqlite3`.
- Fungsi murni wajib punya unit test.
- Id GitHub diperlakukan sebagai string.
- Error keluar dengan struktur `{ code, status, url, body }`.
- Baca `AGENTS.md` sebelum mengubah alur utama (pairing, state, format).
- Jangan commit `.state/`, `*.sqlite`, atau kredensial apa pun.

## Glossary

| Istilah | Arti |
| --- | --- |
| JID | Alamat WhatsApp, mis. `...@s.whatsapp.net`, `...@g.us`, `...@newsletter` |
| Newsletter | Nama protokol untuk "channel" WhatsApp |
| Companion device | Sesi WhatsApp Web yang ditautkan ke akun HP |
| Pairing | Proses menautkan device lewat QR / kode 8 digit |
| Store | Tempat zapo menyimpan kredensial dan state Signal |
| Session id | Kunci durable sesi di dalam store |
| At-least-once | Dijamin tidak hilang, boleh terkirim lebih dari sekali |
| ETag | Penanda versi respons HTTP untuk `If-None-Match` |
| Stanza | Unit pesan XML dalam protokol WhatsApp |
| Write-behind | Penulisan store yang di-batch lalu di-flush |

## Referensi

- [GitHub Events API](https://docs.github.com/en/rest/activity/events)
- [GitHub Actions: events that trigger workflows](https://docs.github.com/en/actions/using-workflows/events-that-trigger-workflows)
- [GitHub Actions cache](https://docs.github.com/en/actions/using-workflows/caching-dependencies-to-speed-up-workflows)
- [zapo.to documentation](https://zapo.to)
- [zapo-js on npm](https://www.npmjs.com/package/zapo-js)
- [WhatsApp formatting](https://faq.whatsapp.com/539178204879377)

## Status verifikasi

| Bagian | Status |
| --- | --- |
| Unit test `format` + `dedupe` + `pairing` + `connection` + `wa-client` | lolos: 50/50 |
| E2E pairing `@zapo-js/fake-server` (pair-success, 515, `isNewLogin`) | lolos, tanpa akun asli |
| Fetch Events API live + format pesan (`--dry-run`) | teruji dengan akun LT-SYAII |
| Store SQLite + konstruksi `WaClient` + `newsletter.send` | smoke test lolos |
| Kode pairing tampil live (`npm start`) | teruji; penyelesaian pairing nyata belum diverifikasi ulang setelah fix |
| Kirim ke channel WhatsApp sungguhan | belum (butuh pairing ulang dari HP) |
| Run penuh di GitHub Actions | belum (butuh secrets + seed state) |

---

<p align="center">
  <sub>Public repository. Dibuat untuk LT-SYAII.</sub>
</p>
