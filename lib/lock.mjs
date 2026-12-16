import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Lock eksklusif per state directory berbasis transaksi SQLite.
 *
 * SQLite hanya aman satu penulis; daemon, pairing, dan one-shot tidak boleh
 * berjalan bersamaan pada state yang sama.
 *
 * Kenapa SQLite, bukan file lock + PID: pengecekan "PID masih hidup" lalu
 * menghapus lock adalah TOCTOU - dua proses bisa sama-sama melihat lock basi,
 * saling menghapus, dan akhirnya dua-duanya mengira memegang lock. Transaksi
 * `BEGIN EXCLUSIVE` memberi jaminan atomik dari database, dan lock otomatis
 * dilepas OS saat proses mati (tidak ada stale lock yang perlu ditebak).
 * Hanya untuk filesystem lokal - jangan pakai di NFS.
 */

export class StateLockError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StateLockError'
  }
}

export const LOCK_FILE = 'notifier.lock.sqlite'

/**
 * Ambil lock di `stateDir`. Mengembalikan handle dengan `release()`.
 * @param {string} stateDir
 * @param {{ pid?: number }} [options]
 */
export function acquireStateLock(stateDir, { pid = process.pid } = {}) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const lockPath = join(stateDir, LOCK_FILE)
  const db = new DatabaseSync(lockPath)

  try {
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    try {
      db.close()
    } catch {}
    if (/busy|locked/i.test(String(error?.message ?? error))) {
      throw new StateLockError(
        `state sedang dipakai proses lain (${lockPath}). Hentikan proses itu dulu.`
      )
    }
    throw error
  }

  try {
    db.exec('CREATE TABLE IF NOT EXISTS holder (pid INTEGER NOT NULL, started_at TEXT NOT NULL)')
    db.prepare('DELETE FROM holder').run()
    db.prepare('INSERT INTO holder (pid, started_at) VALUES (?, ?)').run(
      pid,
      new Date().toISOString()
    )
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    try {
      db.close()
    } catch {}
    throw error
  }

  let released = false
  return {
    path: lockPath,
    release() {
      if (released) return
      released = true
      try {
        db.exec('ROLLBACK')
      } catch {}
      try {
        db.close()
      } catch {}
    }
  }
}
