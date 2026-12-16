#!/usr/bin/env node
/**
 * start.mjs: entry daemon (self-hosted).
 *
 *   npm start               # pairing bila perlu + polling + kirim (24/7)
 *   npm start -- --once     # satu siklus lalu keluar (cron/systemd timer)
 *
 * Pairing adalah bagian dari startup: tidak ada command pairing terpisah
 * yang wajib dijalankan pengguna.
 */
import { statSync } from 'node:fs'
import { createPinoLogger } from 'zapo-js'
import { ConfigError, loadConfig } from '../lib/config.mjs'
import { StateLockError } from '../lib/lock.mjs'
import { createWaClient } from '../lib/wa-client.mjs'
import { PairingRequiredError, SessionFatalError, createWhatsAppSession } from '../lib/session.mjs'
import { createApp } from '../lib/app.mjs'
import { maskJid } from '../lib/mask.mjs'

// File state memuat kunci device: default ketat untuk semua file baru.
process.umask(0o077)

const once = process.argv.includes('--once')

function log(scope, ...args) {
  console.log(new Date().toISOString(), `[${scope}]`, ...args)
}

let app = null
let shuttingDown = false

async function shutdown(code = 0, reason = 'shutdown') {
  if (shuttingDown) {
    process.exit(code || 1)
    return
  }
  shuttingDown = true
  log('daemon', `sinyal ${reason}, membersihkan resource…`)
  try {
    await app?.stop(reason)
  } catch (error) {
    log('daemon', 'stop gagal:', error?.message ?? error)
  }
  process.exitCode = code
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void shutdown(0, signal)
  })
}

async function main() {
  // .env memuat GH_PAT/PAIR_PHONE; jangan biarkan terbaca user lain.
  try {
    const mode = statSync('.env').mode & 0o777
    if (mode & 0o077) {
      log('config', `peringatan: .env dapat dibaca user lain (mode ${mode.toString(8)}); jalankan chmod 600 .env`)
    }
  } catch {}

  const loaded = loadConfig()
  const config = process.argv.includes('--dry-run') ? { ...loaded, dryRun: true } : loaded
  log(
    'config',
    `user=${config.ghUser} target=${maskJid(config.targetJid)} interval=${config.pollIntervalMs}ms state=${config.stateDir} once=${once} dryRun=${config.dryRun}`
  )

  const logger = await createPinoLogger({ level: config.logLevel, pretty: false })
  const sessionLogger = {
    info: (...args) => log('wa', ...args),
    warn: (...args) => log('wa', ...args),
    error: (...args) => log('wa', ...args)
  }

  app = createApp({
    config,
    once,
    log,
    createClient: ({ store }) => createWaClient({ store, logger }),
    createSession: ({ client, store }) => createWhatsAppSession({ client, store, logger: sessionLogger }),
    onFatal: (error) => {
      log('wa', `fatal: ${error?.message ?? error}`)
      process.exitCode = 1
    }
  })

  if (shuttingDown) return // sinyal datang saat inisialisasi
  await app.start()
}

main().catch((error) => {
  if (shuttingDown) return // sinyal sudah menangani cleanup dan exit code
  if (error instanceof ConfigError) {
    console.error(error.message)
    process.exitCode = 78
  } else if (error instanceof StateLockError) {
    console.error(error.message)
    process.exitCode = 75
  } else if (error instanceof PairingRequiredError) {
    console.error(error.message)
    process.exitCode = 2
  } else if (error instanceof SessionFatalError) {
    console.error(`[wa] ${error.message}`)
    process.exitCode = 1
  } else {
    console.error('gagal:', error?.stack ?? error)
    process.exitCode = 1
  }
})
