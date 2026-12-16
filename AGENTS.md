# AGENTS.md

Panduan kerja untuk agent di repo **gh-wa-notifier**: notifier aktivitas GitHub → channel WhatsApp yang **self-hosted**.

## 1. Tujuan Produk

- Aplikasi open-source yang dijalankan operator di VPS/server masing-masing.
- Satu instance untuk satu operator: credentials GitHub dan sesi WhatsApp milik operator sendiri.
- Runtime utama adalah **daemon persistent** (`npm start`), bukan GitHub Actions.
- GitHub Actions hanya CI, testing, release, atau runtime opsional.
- Multi-tenant SaaS **bukan** tujuan project ini.

## 2. Prinsip Umum

- **Bukti dulu, klaim belakangan**: jangan menyatakan fitur "jalan" sebelum ada verifikasi.
- Bedakan jelas: "terlihat benar", "lolos syntax/smoke test", dan "terverifikasi live".
- Perubahan kecil dan terverifikasi lebih baik daripada big-bang.
- Jangan mempertahankan keputusan lama hanya karena sudah terlanjur diimplementasikan.
- Jangan menyalin kode sumber tertutup atau contoh berlisensi.

## 3. Stack

| Library | Peran | Catatan |
|---|---|---|
| `zapo-js` | Klien WhatsApp Web (companion device) | Bukan API resmi WhatsApp |
| `@zapo-js/store-sqlite` | Persistensi kredensial & Signal state | `driver: 'auto'` → `better-sqlite3` atau `node:sqlite` |
| `pino` | Logging library | `pretty: false` di server/CI |
| `qrcode-terminal` | Render QR pairing | Terminal lokal saja |
| `@zapo-js/fake-server` | E2E test tanpa WhatsApp asli | Dev dependency |

Runtime: **Node 22.13+** ESM (`.mjs`). Tidak ada axios, tidak ada framework web.

## 4. Arsitektur

Entry point tipis; core di `lib/`:

```
scripts/start.mjs     # daemon: session + poller + daemon orchestrator
scripts/pair.mjs      # pairing manual (lalu keluar)
scripts/notify.mjs    # satu siklus (one-shot)
scripts/state-crypt.mjs
lib/config.mjs        # validasi env, tanpa default maintainer
lib/lock.mjs          # lock per state dir (single writer)
lib/session.mjs       # lifecycle WhatsApp: connect, reconnect, send, checkpoint
lib/poller.mjs        # penjadwal interval, anti-overlap
lib/cycle.mjs         # fetch -> filter -> dedupe -> format -> kirim -> persist
lib/daemon.mjs        # orkestrasi start/stop
lib/wa-client.mjs     # store SQLite + WaClient
lib/pairing-flow.mjs  # alur pairing (dipakai pair.mjs dan daemon)
lib/pairing.mjs       # wait auth_paired / reconnect pasca-pairing
lib/connection.mjs    # waiter event connection + reason fatal + backoff
lib/reconnect.mjs     # controller reconnect keep-alive
lib/github.mjs        # Events API + ETag + error terstruktur
lib/format.mjs        # pure: event -> teks pesan WA
lib/dedupe.mjs        # pure: state seen-id
lib/seen-store.mjs    # persistensi seen.json
lib/mask.mjs          # masking JID untuk log
```

Aturan pembagian:
- `session.mjs` tidak boleh tahu GitHub/format.
- `cycle.mjs` tidak boleh membuka socket sendiri; kirim lewat `send` yang di-inject.
- `poller.mjs` tidak tahu WhatsApp maupun GitHub.
- Entry point tidak boleh berisi logika bisnis.

## 5. Lifecycle

- `npm start`: load config → validasi → lock → store → pairing bila perlu → connect → polling berkala → shutdown rapi.
- `npm run pair`: pairing manual; keluar setelah reconnect pasca-pairing verifikasi.
- `npm run notify`: satu siklus lalu keluar.
- `npm start -- --once`: satu siklus daemon (cron/systemd timer).
- Shutdown: hentikan poller → tunggu siklus aktif → disconnect → `store.destroy()` (checkpoint WAL) → lepas lock.
- Reconnect hanya untuk close transien; `isLogout`/reason fatal berhenti.
- Hanya satu proses per state dir: `lib/lock.mjs`.

## 6. WhatsApp (zapo-js)

- Companion device; pairing lewat `auth_qr` atau `requestPairingCode`.
- `auth_paired` **bukan** akhir: server mengirim 515, client reconnect dan login sebagai registered device (`connection` open `isNewLogin: true`). Jangan tutup socket sebelum itu.
- `sessionId` adalah kunci durable (`lt-notifier` untuk project ini). Jangan diubah sembarangan.
- `disconnect()` menutup socket dan mempertahankan kredensial.
- `logout()` melepas device dari akun; **jangan** dipanggil kode aplikasi.
- Tidak ada auto-reconnect bawaan; kita yang mengelola lewat `connection` event.
- Store SQLite hanya aman satu penulis.
- `disconnect()` mem-flush write-behind; `store.destroy()` menutup koneksi dan checkpoint WAL.
- `history: { enabled: false }`, `markOnlineOnConnect` default `false`.

## 7. Keamanan

- Tidak ada token, nomor, JID mentah, QR, atau isi state di log/commit.
- `.env` dan `.state/` tidak pernah di-commit (`.gitignore`).
- State berisi kunci device: permission `0700`/`0600`.
- Cache/artifact hanya boleh berisi ciphertext (`scripts/state-crypt.mjs`).
- Jangan menambah default yang mengarah ke maintainer; operator wajib mengisi konfigurasi.
- Retry hanya untuk error transien yang terbukti (429/5xx, timeout), berbatas.
- Error keluar dengan struktur jelas: `{ code, status, url, body }`.

## 8. Testing

- Fungsi murni wajib punya unit test.
- Mock/DI untuk jaringan; jangan kirim WhatsApp sungguhan di test otomatis.
- E2E WhatsApp memakai `@zapo-js/fake-server`, bukan akun asli.
- Test lifecycle daemon, poller (anti-overlap), session (reconnect/fatal), lock, config, cycle (at-least-once), state-crypt.
- Jalankan `npm run check`, `npm test`, `npm run lint:md` sebelum menyatakan selesai.

## 9. Delivery Semantics

- At-least-once bersyarat, bukan exactly-once.
- `seen.json` diperbarui hanya setelah kirim sukses.
- Kirim dan persist bukan transaksi atomik: crash di antaranya bisa mengirim ganda, tidak kehilangan.
- Batas sumber: Events API ±90 hari/300 event, feed bisa terlambat, satu poll hanya halaman pertama (pagination belum diimplementasikan).

## 10. Backward Compatibility

- Format state (SQLite + `seen.json`) dan `sessionId` dipertahankan.
- `GH_PAT`, `GH_USER`, `WA_TARGET_JID`, `WA_STATE_DIR`, `WA_LOG_LEVEL` tetap nama env yang sama; hanya default personal yang dihapus.
- Seed release GPG tetap didukung.
- Cache lama prefix `wa-state-` (plaintext) tidak didekripsi; hapus manual bila ada.

## 11. Format Pesan

- Maksimal 5 baris event per pesan; push repo+branch sama digabung.
- Hanya bold WhatsApp (`*teks*`) + simbol (•, ↗, …). Tanpa emoji/italic/monospace.
- `*` di teks bebas dinetralkan menjadi `∗`.
- Setiap baris menyertakan link setelah `↗`.

## 12. Konvensi

- ID event GitHub selalu **string**.
- Log berprefix scope (`[github]`, `[wa]`, `[state]`, …), JID dimask.
- `npm run check` = syntax semua modul; `npm test` = seluruh suite.
