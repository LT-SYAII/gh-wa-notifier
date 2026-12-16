#!/usr/bin/env node
/**
 * start.mjs: daemon utama (self-hosted).
 *
 *   npm start               # daemon 24/7: WhatsApp + polling GitHub + kirim
 *   npm start -- --once     # satu siklus lalu keluar (cron/systemd timer)
 *
 * Pairing inline hanya dilakukan bila belum ada sesi DAN terminal TTY.
 * Pairing manual: npm run pair.
 */
import { stdin } from 'node:process'
import { join } from 'node:path'
import { createPinoLogger } from 'zapo-js'
import { ConfigError, loadConfig } from '../lib/config.mjs'
import { acquireStateLock } from '../lib/lock.mjs'
import { createWaClient, createWaStore } from '../lib/wa-client.mjs'
import { PairingRequiredError, SessionFatalError, createWhatsAppSession } from '../lib/session.mjs'
import { createSeenStore } from '../lib/seen-store.mjs'
import { createNotificationCycle } from '../lib/cycle.mjs'
import { createDaemon } from '../lib/daemon.mjs'
import { askPhone, pairClient } from '../lib/pairing-flow.mjs'
import { maskJid } from '../lib/mask.mjs'

const once = process.argv.includes('--once')

function log(scope, ...args) {
  console.log(new Date().toISOString(), `[${scope}]`, ...args)
}

let lock
let store
let client
let session
let daemon
let shuttingDown = false

async function shutdown(code = 0, reason = 'shutdown') {
  if (shuttingDown) {
    process.exit(code || 1)
    return
  }
  shuttingDown = true
  log('daemon', `shutdown (${reason})…`)
  try {
    await daemon?.stop(reason)
  } catch (error) {
    log('daemon', 'stop gagal:', error?.message ?? error)
  }
  lock?.release()
  process.exit(code)
}

async function main() {
  const loaded = loadConfig()
  const config = process.argv.includes('--dry-run') ? { ...loaded, dryRun: true } : loaded
  log(
    'config',
    `user=${config.ghUser} target=${maskJid(config.targetJid)} interval=${config.pollIntervalMs}ms state=${config.stateDir} once=${once} dryRun=${config.dryRun}`
  )
  log(
    'config',
    `trigger=${process.env.GITHUB_EVENT_NAME ?? 'lokal'} run=${process.env.GITHUB_RUN_ID ?? '-'}`
  )

  lock = acquireStateLock(config.stateDir)
  store = createWaStore(join(config.stateDir, 'state.sqlite'))
  const logger = await createPinoLogger({ level: config.logLevel, pretty: false })
  client = createWaClient({ store, logger })

  await client.auth.loadOrCreateCredentials()
  if (!config.dryRun && !client.getState().registered) {
    // Pairing adalah langkah sementara di lifecycle yang sama, bukan proses
    // terpisah: npm start menanganinya lalu lanjut ke polling.
    const phone = await askPhone()
    if (!phone && !stdin.isTTY) {
      throw new PairingRequiredError(
        'belum ada sesi WhatsApp dan terminal bukan TTY. Isi PAIR_PHONE untuk pairing headless, atau jalankan npm run pair di terminal.'
      )
    }
    await pairClient({ client, phone })
    // Setelah reconnect pasca-pairing selesai, mulai koneksi daemon yang bersih.
    await client.disconnect()
  }

  session = createWhatsAppSession({
    client,
    store,
    logger: {
      info: (...args) => log('wa', ...args),
      warn: (...args) => log('wa', ...args),
      error: (...args) => log('wa', ...args)
    }
  })

  const cycle = createNotificationCycle({
    config,
    seenStore: createSeenStore(join(config.stateDir, 'seen.json')),
    send: (text) => session.send(config.targetJid, text),
    log
  })
  daemon = createDaemon({ config, session, cycle, log })

  session.on((event, payload) => {
    if (event === 'fatal') {
      void shutdown(1, payload?.message ?? 'fatal')
    }
  })

  if (once) {
    if (!config.dryRun) await session.connect()
    try {
      const result = await cycle.runOnce()
      log('notify', `selesai: ${result.status}${result.count ? ` (${result.count} event)` : ''}`)
    } finally {
      await session.close()
    }
    lock?.release()
    process.exit(0)
  }

  await daemon.start()
  log('daemon', 'berjalan 24/7. Tekan Ctrl+C untuk berhenti.')
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    void shutdown(0, signal)
  })
}

/** Bersihkan resource apa pun yang sudah dibuka saat startup gagal. */
async function cleanupResources() {
  try {
    if (session) {
      // session.close: disconnect + checkpoint/close store (idempoten)
      await session.close()
    } else {
      try {
        await client?.disconnect()
      } catch {}
      try {
        await store?.destroy()
      } catch {}
    }
  } finally {
    lock?.release()
  }
}

main().catch(async (error) => {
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
  await cleanupResources()
})
