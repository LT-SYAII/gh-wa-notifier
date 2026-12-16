import { join } from 'node:path'
import { stdin } from 'node:process'
import { acquireStateLock } from './lock.mjs'
import { createWaClient, createWaStore } from './wa-client.mjs'
import { PairingRequiredError, createWhatsAppSession } from './session.mjs'
import { createSeenStore } from './seen-store.mjs'
import { createNotificationCycle } from './cycle.mjs'
import { createDaemon } from './daemon.mjs'
import { askPhone, pairClient } from './pairing-flow.mjs'

/**
 * Satu lifecycle aplikasi: config sudah divalidasi, lalu
 * lock -> store -> client -> pairing bila perlu -> session -> poller.
 *
 * Semua dependency bisa di-inject agar integration test bisa memakai
 * fake server / mock tanpa menambahkan test hook ke jalur produksi.
 */
export function createApp({
  config,
  log = () => {},
  once = false,
  onFatal = () => {},
  acquireLock = acquireStateLock,
  createStore = createWaStore,
  createClient = ({ store }) => createWaClient({ store }),
  createSession = (deps) => createWhatsAppSession(deps),
  createCycle = (deps) => createNotificationCycle(deps),
  createDaemonImpl = createDaemon,
  pair = pairClient,
  askPhoneImpl = askPhone,
  isTTY = () => Boolean(stdin.isTTY)
}) {
  let lock = null
  let store = null
  let client = null
  let session = null
  let daemon = null
  let started = false
  let stopped = false
  let stopPromise = null

  /**
   * Idempotent. Tidak bergantung pada daemon/session sudah dibuat: resource
   * apa pun yang sudah terbuka tetap dibersihkan (startup bisa gagal di tengah).
   */
  function stop(reason = 'shutdown') {
    if (stopPromise) return stopPromise
    stopped = true
    stopPromise = (async () => {
      log('daemon', `shutdown (${reason})…`)
      try {
        if (daemon) {
          await daemon.stop(reason)
        } else if (session) {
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
        lock = null
      }
    })()
    return stopPromise
  }

  async function start() {
    if (started || stopped) return
    started = true
    try {
      lock = acquireLock(config.stateDir)
      store = createStore(join(config.stateDir, 'state.sqlite'))
      client = await createClient({ store, config })

      await client.auth.loadOrCreateCredentials()
      if (!config.dryRun && !client.getState().registered) {
        // Pairing adalah fase sementara dari lifecycle yang sama.
        const phone = await askPhoneImpl()
        if (!phone && !isTTY()) {
          throw new PairingRequiredError(
            'belum ada sesi WhatsApp dan terminal bukan TTY. Isi PAIR_PHONE untuk pairing headless.'
          )
        }
        await pair({ client, phone })
        // Setelah reconnect pasca-pairing selesai, mulai koneksi daemon yang bersih.
        await client.disconnect()
      }
      if (stopped) return

      session = createSession({ client, store, config })
      session.on((event, payload) => {
        if (event !== 'fatal') return
        void stop('fatal')
        onFatal(payload)
      })

      const seenStore = createSeenStore(join(config.stateDir, 'seen.json'))
      const cycle = createCycle({ session, config, seenStore, log })

      if (once) {
        if (!config.dryRun) await session.connect()
        const result = await cycle.runOnce()
        log('notify', `selesai: ${result.status}${result.count ? ` (${result.count} event)` : ''}`)
        await stop('once')
        return result
      }

      daemon = createDaemonImpl({ config, session, cycle, log })
      await daemon.start()
      if (stopped) return
      log('daemon', 'berjalan. Tekan Ctrl+C untuk berhenti.')
    } catch (error) {
      await stop('startup_failed')
      throw error
    }
  }

  return {
    start,
    stop,
    get session() {
      return session
    },
    get lock() {
      return lock
    },
    get store() {
      return store
    }
  }
}
