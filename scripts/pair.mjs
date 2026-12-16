#!/usr/bin/env node
/**
 * pair.mjs: pairing manual WhatsApp (sekali), lalu keluar.
 *
 *   npm run pair
 *   PAIR_PHONE=628123456789 npm run pair
 *
 * Untuk menjalankan aplikasi 24/7 gunakan `npm start` (daemon).
 * JANGAN jalankan pairing di GitHub Actions.
 */
import { createWaClient, createWaStore, hardenStateFile, STATE_DIR } from '../lib/wa-client.mjs'
import { acquireStateLock } from '../lib/lock.mjs'
import { askPhone, pairClient } from '../lib/pairing-flow.mjs'

const logger = {
  level: 'warn',
  trace() {},
  debug() {},
  info() {},
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  child() {
    return this
  }
}

let lock
let store
let client
let exitCode = 0

try {
  lock = acquireStateLock(STATE_DIR)
  store = createWaStore()
  client = createWaClient({ store, logger })

  // Pola botwa: cek kredensial tersimpan dulu, baru tanya nomor.
  await client.auth.loadOrCreateCredentials()
  if (client.getState().registered) {
    console.log('Sesi WhatsApp sudah tersimpan; tidak perlu pairing.')
    console.log('Jalankan npm start untuk memakai atau menjaga sesi.')
  } else {
    const phone = await askPhone()
    const { credentials } = await pairClient({ client, phone })
    hardenStateFile()
    console.log(`Sesi aktif sebagai ${credentials?.meJid ?? '(jid tidak diketahui)'}.`)
  }
} catch (error) {
  exitCode = 1
  if (error?.name === 'StateLockError') {
    console.error(error.message)
  } else if (error?.isLogout) {
    console.error('Sesi tersimpan sudah di-logout dari HP. Hapus .state/ lalu pairing ulang.')
  } else if (error?.reason === 'failure_not_authorized' || error?.reason === 'failure_locked') {
    console.error('Sesi tersimpan tidak valid di server. Hapus .state/ lalu pairing ulang.')
  } else {
    console.error('pairing gagal:', error?.stack ?? error)
  }
} finally {
  try {
    await client?.disconnect()
  } catch {}
  try {
    await store?.destroy()
  } catch {}
  hardenStateFile()
  lock?.release()
}

process.exitCode = exitCode
