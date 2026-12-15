import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createStore, WaClient } from 'zapo-js'
import { createSqliteStore } from '@zapo-js/store-sqlite'

export const SESSION_ID = 'lt-notifier'
export const STATE_DIR = resolve(process.env.WA_STATE_DIR ?? '.state')
export const STATE_DB = resolve(STATE_DIR, 'state.sqlite')

/** Kredensial adalah secret: ketatkan permission file/dir (best-effort). */
function harden(path, mode) {
  if (process.platform === 'win32') return
  try {
    if (existsSync(path)) chmodSync(path, mode)
  } catch {
    // permission tidak bisa diubah (mis. filesystem read-only) -> jangan gagal
  }
}

/**
 * `state.sqlite` (+ WAL/SHM saat masih terbuka) berisi kunci device;
 * pastikan hanya owner yang bisa baca.
 */
export function hardenStateFile(path = STATE_DB) {
  harden(path, 0o600)
  harden(`${path}-wal`, 0o600)
  harden(`${path}-shm`, 0o600)
}

/**
 * Store SQLite dengan semua domain persisten yang dibutuhkan sesi.
 * messages/threads/contacts dimatikan: notifier tidak butuh arsip mailbox.
 *
 * Pragmas mengikuti pola botwa: WAL + busy_timeout supaya aman saat cache
 * Actions dipulihkan atau ada proses lain membaca file yang sama.
 */
export function createWaStore(path = STATE_DB) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  harden(dirname(path), 0o700)
  return createStore({
    backends: {
      sqlite: createSqliteStore({
        path,
        driver: 'auto',
        pragmas: {
          journal_mode: 'WAL',
          synchronous: 'NORMAL',
          busy_timeout: 5_000
        }
      })
    },
    providers: {
      auth: 'sqlite',
      signal: 'sqlite',
      preKey: 'sqlite',
      session: 'sqlite',
      identity: 'sqlite',
      senderKey: 'sqlite',
      appState: 'sqlite',
      privacyToken: 'sqlite',
      messages: 'none',
      threads: 'none',
      contacts: 'none'
    }
  })
}

/**
 * WaClient untuk notifier. history dimatikan (tidak perlu sinkron mailbox)
 * dan markOnlineOnConnect dibiarkan default (false) agar bot tidak terlihat
 * online.
 */
export function createWaClient({ store, logger } = {}) {
  return new WaClient(
    {
      store: store ?? createWaStore(),
      sessionId: SESSION_ID,
      history: { enabled: false },
      // Pulihkan otomatis bila versi client dianggap terlalu tua oleh server.
      recoverFromClientTooOld: true
    },
    logger
  )
}
