import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { parseState, serializeState } from './dedupe.mjs'

/**
 * Persistensi `seen.json` (id event + ETag) dengan permission ketat.
 *
 * Penulisan atomik: tulis ke file sementara di direktori yang sama, fsync,
 * lalu rename. Crash di tengah tidak pernah meninggalkan seen.json separuh
 * tertulis (rename bersifat atomik dalam satu filesystem).
 */
export function createSeenStore(file) {
  return {
    file,
    read() {
      if (!existsSync(file)) return { ids: [], etag: undefined, exists: false }
      // parseState toleran: file rusak dianggap kosong (kirim ulang > kehilangan).
      return { ...parseState(readFileSync(file, 'utf8')), exists: true }
    },
    write(state) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
      try {
        const fd = openSync(tmp, 'wx', 0o600)
        try {
          writeSync(fd, serializeState(state))
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        renameSync(tmp, file)
      } finally {
        try {
          unlinkSync(tmp)
        } catch {
          // sudah ter-rename / tidak pernah dibuat
        }
      }
      try {
        chmodSync(file, 0o600)
      } catch {}
    }
  }
}
