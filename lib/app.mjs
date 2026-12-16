import { join } from 'node:path'
import { stdin } from 'node:process'
import { acquireStateLock } from './lock.mjs'
import { createWaClient, createWaStore, hardenStateFile } from './wa-client.mjs'
import { PairingRequiredError, createWhatsAppSession } from './session.mjs'
import { createSeenStore } from './seen-store.mjs'
import { createNotificationCycle } from './cycle.mjs'
import { createDaemon } from './daemon.mjs'
import { askPhone, pairClient } from './pairing-flow.mjs'

/**
 * Wiring siklus produksi: notifikasi dikirim lewat session ke target JID.
 * (Ini titik yang pernah hilang: createCycle hanya menerima `session` tanpa
 * `send`, sehingga pengiriman gagal saat ada event baru.)
 */
function defaultCreateCycle({ session, config, seenStore, log, fetchEvents }) {
  return createNotificationCycle({
    config,
    seenStore,
    log,
    send: (text) => session.send(config.targetJid, text),
    ...(fetchEvents ? { fetchEvents } : {})
  })
}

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
  createCycle = defaultCreateCycle,
  createDaemonImpl = createDaemon,
  pair = pairClient,
  askPhoneImpl = askPhone,
  isTTY = () => Boolean(stdin.isTTY),
  fetchEvents
}) {
  let lock = null
  let store = null
  let client = null
  let session = null
  let daemon = null
  let started = false
  let stopped = false
  let stopPromise = null
  const abort = new AbortController()

  /**
   * Idempotent. Tidak bergantung pada daemon/session sudah dibuat: resource
   * apa pun yang sudah terbuka tetap dibersihkan (startup bisa gagal di tengah).
   */
  function stop(reason = 'shutdown') {
    if (stopPromise) return stopPromise
    stopped = true
    abort.abort()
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
        hardenStateFile(join(config.stateDir, 'state.sqlite'))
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
      // State berisi kunci device: ketatkan file yang mungkin dibuat versi lama.
      hardenStateFile(join(config.stateDir, 'state.sqlite'))

      client = await createClient({ store, config })
      if (stopped) {
        // stop() mungkin sudah menutup store saat factory masih pending.
        try {
          await client.disconnect()
        } catch {}
        return
      }

      await client.auth.loadOrCreateCredentials()
      if (stopped) return

      if (!config.dryRun && !client.getState().registered) {
        // Pairing adalah fase sementara dari lifecycle yang sama.
        const phone = await askPhoneImpl({ signal: abort.signal })
        if (stopped) return
        if (!phone && !isTTY()) {
          throw new PairingRequiredError(
            'belum ada sesi WhatsApp dan terminal bukan TTY. Isi PAIR_PHONE untuk pairing headless.'
          )
        }
        await pair({ client, phone, signal: abort.signal })
        if (stopped) return
        // Setelah reconnect pasca-pairing selesai, mulai koneksi daemon yang bersih.
        await client.disconnect()
        if (stopped) return
      }

      session = createSession({ client, store, config })
      session.on((event, payload) => {
        if (event !== 'fatal') return
        void stop('fatal')
        onFatal(payload)
      })

      const seenStore = createSeenStore(join(config.stateDir, 'seen.json'))
      const cycle = createCycle({ session, config, seenStore, log, fetchEvents })

      if (once) {
        if (!config.dryRun) await session.connect()
        if (stopped) return
        const result = await cycle.runOnce()
        log('notify', `selesai: ${result.status}${result.count ? ` (${result.count} event)` : ''}`)
        await stop('once')
        return result
      }

      if (stopped) return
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
