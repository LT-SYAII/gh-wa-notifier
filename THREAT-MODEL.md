# Threat model: gh-wa-notifier
<!-- threat-model-format: 1 -->

> Draft yang dihasilkan agent. Belum dibaca owner; perbaiki sesuai keputusanmu.
> Entri yang ditandai `(assumed)` adalah asumsi yang perlu dikonfirmasi.

## System

Aplikasi self-hosted di server operator: daemon Node.js yang memantau aktivitas
akun GitHub lewat Events API dan mengirim ringkasannya ke WhatsApp channel/chat
melalui `zapo-js` (companion device, bukan API resmi). Satu instance untuk satu
operator, dijalankan dengan `npm start` atau satu siklus `npm run notify`.
Test (`test/`), CI (`.github/workflows/ci.yml`), dan dokumentasi tidak ikut
berjalan di produksi.

## Principals

- P1 WhatsApp server/peer: pihak remote yang mengirim event koneksi, close
  reason, dan ack pesan. Controls: isi stream dan status koneksi.
- P2 GitHub API server: sumber data event dan body error. Controls: JSON event,
  header (ETag, rate limit), body error.
- P3 GitHub user/penulis PR/commit di repo yang dipantau: Controls: teks bebas
  (judul PR, commit message, nama branch) yang berakhir di pesan.
- P4 User lokal tanpa privilege di host: Controls: hanya bisa membaca file yang
  permission-nya mengizinkan.
- P5 Operator: memasang, mengisi `.env`, pairing, dan menjalankan daemon.
  Trusted untuk konfigurasi (token, nomor, target JID).

## Assets

- A1 Kredensial device WhatsApp + Signal state (`.state/state.sqlite`, -wal, -shm):
  siapa pun yang memilikinya bisa menyamar sebagai device dan membaca/mengirim pesan.
- A2 GitHub PAT (`GH_PAT`): akses ke data GitHub sesuai scope.
- A3 Nomor WhatsApp dan JID: PII.
- A4 Integritas pesan notifikasi: operator mempercayai isinya.
- A5 State dedupe (`seen.json`): integritas notifikasi (tidak hilang/ganda).

## Wanted

- W1 A1 atau A2 terbaca pihak yang tidak berhak lewat log, file state, backup,
  `.env`, cache/artifact, atau proses lain. Where: S3, S5, S6.
- W2 Peer remote membuat daemon menggantung, tidak bisa shutdown, atau restart
  tanpa batas. Where: S1, S4.
- W3 Teks dari P2/P3 memalsukan baris/format log atau pesan. Where: S3.
- W4 Dua proses menulis state yang sama (lock bypass/corruption). Where: S4.
- W5 Sesi yang sudah logout/fallback tetap dianggap valid. Where: S1.

## Not wanted

- N1 DoS yang butuh operator sendiri salah konfigurasi (interval ekstrem, path aneh).
  Reason: self-inflicted, single-tenant. Source: docs konfigurasi.
- N2 Missing hardening header / CSP. Reason: tidak ada server HTTP.
  Source: arsitektur.
- N3 Timing difference pada nilai non-secret. Reason: tidak ada material rahasia di jalur itu.
- N4 Temuan di test/ dan dokumentasi. Reason: tidak ikut produksi.

## Validation

- V1 Finding harus menyebut principal, input yang dikendalikan, kontrol yang hilang,
  dan hasil yang bisa diamati owner (bukan hanya best practice).
- V2 Bukti sumber dengan `file:line`; bila perilaku library menentukan, tunjukkan
  source dependency versi terpasang di `node_modules/`.
- V3 Jangan menghubungi WhatsApp/GitHub sungguhan untuk membuktikan temuan.
  Gunakan unit test, fake server (`@zapo-js/fake-server`), atau fixture lokal.
- V4 Efek minimum yang cukup: satu baris log palsu, satu pesan ganda, satu file terbaca.
  Jangan mengeksploitasi lebih jauh.
- V5 Jalankan `npm run check`, `npm test`, `npm run lint:md` untuk regresi.

## Surfaces

### S1 WhatsApp session lifecycle

- paths: `lib/session.mjs`, `lib/reconnect.mjs`, `lib/pairing.mjs`, `lib/pairing-flow.mjs`, `lib/connection.mjs`, `lib/wa-client.mjs`
- reached by: P1, P5
- input: event `connection` (open/close + reason/isLogout), QR/pairing code, ack pesan.
- invariants:
  - I1 Pairing tidak dianggap selesai sebelum reconnect pasca-pairing (`isNewLogin`).
    Enforced: `lib/pairing.mjs` `waitPostPairReconnect`.
  - I2 Close non-fatal di-reconnect berbackoff; fatal/logout berhenti.
    Enforced: `lib/reconnect.mjs` `handleConnection`.
  - I3 Connect dan reconnect dibatasi timeout; tidak menggantung selamanya.
    Enforced: `lib/session.mjs` `connectOnce`, `lib/reconnect.mjs` `schedule`.
  - I4 `disconnect()` + `store.destroy()` dijalankan sekali saat shutdown.
    Enforced: `lib/session.mjs` `close`.
- sinks: socket WhatsApp, kredensial state, log.

### S2 GitHub events ingestion

- paths: `lib/github.mjs`
- reached by: P2, P5
- input: JSON event, header ETag/rate limit, body error.
- invariants:
  - I1 Hanya 429/5xx/403 rate limit/network yang di-retry, berbatas.
    Enforced: `lib/github.mjs` `fetchUserEvents`.
  - I2 Retry-After / X-RateLimit-Reset dihormati.
    Enforced: `lib/github.mjs` `retryDelayMs`.
  - I3 Token hanya ke `api.github.com`, tidak ke URL dari data.
    Enforced: `lib/github.mjs` `API`.
- sinks: request HTTP keluar, log.

### S3 Notification formatting and dispatch

- paths: `lib/format.mjs`, `lib/cycle.mjs`, `lib/seen-store.mjs`, `lib/safe-text.mjs`, `lib/mask.mjs`
- reached by: P2, P3
- input: field event (repo, ref, judul, commit message, url), isi error.
- invariants:
  - I1 Satu event = satu baris; karakter kontrol dan `*` dinetralkan.
    Enforced: `lib/safe-text.mjs` `sanitizeWhatsApp`.
  - I2 `seen.json` ditulis hanya setelah kirim sukses, secara atomik.
    Enforced: `lib/cycle.mjs` `runOnce`, `lib/seen-store.mjs` `write`.
  - I3 JID dimask di log. Enforced: `lib/mask.mjs` `maskJid`.
- sinks: pengiriman WhatsApp, `seen.json`, log.

### S4 Application lifecycle and state ownership

- paths: `lib/app.mjs`, `lib/daemon.mjs`, `lib/poller.mjs`, `lib/lock.mjs`, `scripts/start.mjs`, `scripts/notify.mjs`
- reached by: P5, P4
- input: sinyal, konfigurasi, state lokal.
- invariants:
  - I1 Satu pemilik state: lock SQLite eksklusif per state dir.
    Enforced: `lib/lock.mjs` `acquireStateLock`.
  - I2 Tidak ada polling overlap. Enforced: `lib/poller.mjs` `tick`.
  - I3 Shutdown idempotent dan menunggu siklus aktif.
    Enforced: `lib/app.mjs` `stop`, `lib/daemon.mjs` `stop`.
  - I4 State dir `0700`, file `0600`. Enforced: `lib/wa-client.mjs` `createWaStore`.
- sinks: SQLite, sinyal proses, lock file.

### S5 Configuration

- paths: `lib/config.mjs`, `.env.example`
- reached by: P5
- input: environment/.env.
- invariants:
  - I1 Tidak ada default yang mengarah ke maintainer.
    Enforced: `lib/config.mjs` `loadConfig`.
  - I2 Konfigurasi tidak valid menghentikan startup dengan pesan jelas.
    Enforced: `lib/config.mjs` `ConfigError`.
- sinks: startup.

### S6 Deployment

- paths: `deploy/**`, `.github/workflows/**`
- reached by: P5, P4
- input: unit systemd, workflow CI.
- invariants:
  - I1 Service berjalan sebagai user non-root dengan proteksi filesystem.
    Enforced: `deploy/gh-wa-notifier.service`.
  - I2 CI tidak memakai secrets runtime bot.
    Enforced: `.github/workflows/ci.yml`.
- sinks: host server, Actions runner.

## Global invariants

- G1 Tidak ada token, JID mentah, QR, pairing code, atau isi state di log/commit.
- G2 State WhatsApp tidak pernah plaintext di cache/artifact/release asset.
  Enforced: `.github/workflows/**` (tidak ada jalur runtime), README backup.
- G3 `sessionId` tetap `lt-notifier`; state lama tetap kompatibel.
  Enforced: `lib/wa-client.mjs` `SESSION_ID`.
