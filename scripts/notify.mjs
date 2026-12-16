#!/usr/bin/env node
/**
 * notify.mjs: satu siklus notifikasi (one-shot).
 *
 *   npm run notify
 *   npm run notify -- --dry-run
 *
 * Dipakai untuk debugging, cron eksternal, atau GitHub Actions opsional.
 * Untuk operasi 24/7 gunakan `npm start` (daemon).
 */
import { join } from 'node:path'
import { createPinoLogger } from 'zapo-js'
import { ConfigError, loadConfig } from '../lib/config.mjs'
import { acquireStateLock } from '../lib/lock.mjs'
import { createWaClient, createWaStore } from '../lib/wa-client.mjs'
import { PairingRequiredError, SessionFatalError, createWhatsAppSession } from '../lib/session.mjs'
import { createSeenStore } from '../lib/seen-store.mjs'
import { createNotificationCycle } from '../lib/cycle.mjs'

process.umask(0o077) // state memuat kunci device

const dryRun = process.argv.includes('--dry-run')

function log(scope, ...args) {
  console.log(new Date().toISOString(), `[${scope}]`, ...args)
}

let lock
let store
let session

async function main() {
  const config = { ...loadConfig(), dryRun: dryRun || process.env.DRY_RUN === '1' }
  lock = acquireStateLock(config.stateDir)
  store = createWaStore(join(config.stateDir, 'state.sqlite'))
  const logger = await createPinoLogger({ level: config.logLevel, pretty: false })
  const client = createWaClient({ store, logger })
  session = createWhatsAppSession({
    client,
    store,
    logger: {
      info: (...args) => log('wa', ...args),
      warn: (...args) => log('wa', ...args),
      error: (...args) => log('wa', ...args)
    }
  })

  // Dry-run tidak butuh koneksi WhatsApp.
  if (!config.dryRun) await session.connect()

  const cycle = createNotificationCycle({
    config,
    seenStore: createSeenStore(join(config.stateDir, 'seen.json')),
    send: (text) => session.send(config.targetJid, text),
    log
  })
  const result = await cycle.runOnce()
  log('notify', `selesai: ${result.status}${result.count ? ` (${result.count} event)` : ''}`)
}

main()
  .catch((error) => {
    if (error instanceof ConfigError) {
      console.error(error.message)
      process.exitCode = 78
    } else if (error?.name === 'StateLockError') {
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
  .finally(async () => {
    if (session) {
      await session.close()
    } else {
      // Setup gagal sebelum session dibuat: jangan tinggalkan store terbuka.
      try {
        await store?.destroy()
      } catch {}
    }
    lock?.release()
  })
