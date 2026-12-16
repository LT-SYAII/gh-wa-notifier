import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseState, serializeState } from './dedupe.mjs'

/**
 * Persistensi `seen.json` (id event + ETag) dengan permission ketat.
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
      writeFileSync(file, serializeState(state), { mode: 0o600 })
      try {
        chmodSync(file, 0o600)
      } catch {}
    }
  }
}
