import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Lock eksklusif per state directory.
 *
 * SQLite hanya aman satu penulis; daemon, perintah pairing, dan one-shot
 * tidak boleh berjalan bersamaan pada state yang sama. Lock berbasis file
 * O_EXCL dengan PID; lock basi (proses sudah mati) dibersihkan otomatis.
 * Hanya untuk filesystem lokal - jangan pakai di NFS.
 */

export class StateLockError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StateLockError'
  }
}

export const LOCK_FILE = 'notifier.lock'

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM berarti proses ada tetapi milik user lain.
    return error?.code === 'EPERM'
  }
}

function readLockInfo(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Ambil lock di `stateDir`. Mengembalikan handle dengan `release()`.
 * @param {string} stateDir
 * @param {{ pid?: number, isAlive?: (pid: number) => boolean, maxAttempts?: number }} [options]
 */
export function acquireStateLock(
  stateDir,
  { pid = process.pid, isAlive = isPidAlive, maxAttempts = 3 } = {}
) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const lockPath = join(stateDir, LOCK_FILE)

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(fd, JSON.stringify({ pid, startedAt: new Date().toISOString() }))
      } finally {
        closeSync(fd)
      }
      let released = false
      return {
        path: lockPath,
        release() {
          if (released) return
          released = true
          const info = readLockInfo(lockPath)
          // Jangan hapus lock milik proses lain.
          if (info && info.pid !== pid) return
          try {
            unlinkSync(lockPath)
          } catch {}
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const info = readLockInfo(lockPath)
      if (info && isAlive(info.pid)) {
        throw new StateLockError(
          `state sedang dipakai proses lain (pid ${info.pid}). Hentikan proses itu dulu.`
        )
      }
      // Lock basi: pemiliknya sudah mati atau file rusak.
      try {
        unlinkSync(lockPath)
      } catch {}
    }
  }
  throw new StateLockError(`gagal mendapatkan lock di ${lockPath} setelah ${maxAttempts} percobaan`)
}
