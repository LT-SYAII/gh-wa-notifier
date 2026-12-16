import { createReconnectController } from './reconnect.mjs'
import { isFatalReason, waitForConnection } from './connection.mjs'

/**
 * Lifecycle koneksi WhatsApp yang dipakai semua entry point.
 *
 * Modul ini sengaja tidak tahu apa-apa soal GitHub atau format notifikasi:
 * hanya connect, reconnect, kirim, dan shutdown + checkpoint store.
 */

export class PairingRequiredError extends Error {
  constructor(message = 'sesi WhatsApp belum di-pair: jalankan npm start sekali untuk pairing') {
    super(message)
    this.name = 'PairingRequiredError'
    this.fatal = true
  }
}

export class SessionFatalError extends Error {
  constructor(message, { reason, isLogout = false } = {}) {
    super(message)
    this.name = 'SessionFatalError'
    this.reason = reason
    this.isLogout = isLogout
    this.fatal = true
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * @param {object} options
 * @param {object} options.client WaClient
 * @param {{ destroy?: () => Promise<void> }} [options.store]
 * @param {object} [options.logger] fungsi log opsional (default: console)
 * @param {number} [options.connectTimeoutMs]
 * @param {number} [options.maxConnectAttempts]
 * @param {object} [options.reconnectOptions] diteruskan ke createReconnectController
 * @param {(ms: number) => Promise<void>} [options.wait] untuk test
 */
export function createWhatsAppSession({
  client,
  store,
  logger = console,
  connectTimeoutMs = 60_000,
  maxConnectAttempts = 3,
  reconnectOptions = {},
  wait = sleep
}) {
  let state = 'idle' // idle | connecting | open | closed
  let closed = false
  const listeners = new Set()

  const emit = (event, payload) => {
    for (const listener of listeners) {
      try {
        listener(event, payload)
      } catch {}
    }
  }

  const controller = createReconnectController({
    client,
    onSchedule: ({ attempt, maxAttempts, delayMs, reason }) => {
      state = 'connecting'
      logger.warn?.(
        `[wa] koneksi terputus (${reason}); reconnect ${attempt}/${maxAttempts} dalam ${delayMs}ms`
      )
    },
    onFatal: (error) => {
      state = 'closed'
      const fatal = new SessionFatalError(error.message, {
        reason: error.reason
      })
      logger.error?.(`[wa] ${error.message}`)
      emit('fatal', fatal)
    },
    ...reconnectOptions
  })

  const onConnection = (event) => {
    if (state === 'closed') return
    if (event?.status === 'open') {
      // Teruskan ke controller agar hitungan percobaan reconnect ter-reset
      // setelah reconnect berhasil.
      controller.handleConnection(event)
      const wasClosed = state !== 'open'
      state = 'open'
      if (wasClosed) emit('open', event)
      return
    }
    if (event?.status !== 'close') return
    if (event.reason === 'client_disconnected') return // shutdown sendiri
    emit('close', event)
    // Saat connect awal, connectWithRetry yang menangani kegagalan lewat waiter.
    if (state === 'connecting') return
    if (event.isLogout) {
      state = 'closed'
      emit(
        'fatal',
        new SessionFatalError('device di-logout/unlink dari HP; pairing ulang diperlukan', {
          reason: event.reason,
          isLogout: true
        })
      )
      return
    }
    if (isFatalReason(event.reason)) {
      state = 'closed'
      emit(
        'fatal',
        new SessionFatalError(`disconnect fatal (${event.reason}); pairing ulang diperlukan`, {
          reason: event.reason
        })
      )
      return
    }
    controller.handleConnection(event)
  }
  client.on('connection', onConnection)

  async function connectOnce() {
    const waiter = waitForConnection(client, { timeoutMs: connectTimeoutMs })
    // Satu batas waktu untuk keseluruhan proses: connect() + menunggu open.
    // client.connect() bisa menggantung (socket diam), jadi race wajib.
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`timeout ${connectTimeoutMs}ms menunggu koneksi WhatsApp`)
        error.code = 'CONNECT_TIMEOUT'
        reject(error)
      }, connectTimeoutMs)
    })
    timeout.catch(() => {}) // dikonsumsi via race; cegah unhandled rejection
    const connectPromise = client.connect()
    connectPromise.catch(() => {}) // bila timeout menang, rejection telat tidak bocor
    try {
      await Promise.race([connectPromise, timeout])
      if (!client.getCredentials()?.meJid) throw new PairingRequiredError()
      return await Promise.race([waiter.promise, timeout])
    } finally {
      clearTimeout(timer)
      waiter.cancel()
    }
  }

  return {
    get state() {
      return state
    },
    get credentials() {
      return client.getCredentials()
    },
    on(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /**
     * Connect (dengan retry berbackoff untuk kegagalan transien).
     * Melempar PairingRequiredError bila belum ada sesi dan
     * SessionFatalError untuk logout/alasan fatal.
     */
    async connect() {
      if (state === 'open') return { status: 'open' }
      if (state === 'closed') throw new SessionFatalError('sesi sudah ditutup')
      for (let attempt = 1; ; attempt += 1) {
        state = 'connecting'
        logger.info?.(`[wa] connect percobaan ${attempt}/${maxConnectAttempts}…`)
        try {
          const event = await connectOnce()
          if (closed) {
            // close() dipanggil saat connect berjalan: jangan hidupkan lagi.
            throw new SessionFatalError('sesi ditutup saat connect')
          }
          state = 'open'
          logger.info?.(`[wa] connection open (isNewLogin=${Boolean(event?.isNewLogin)})`)
          return event
        } catch (error) {
          if (error instanceof PairingRequiredError) {
            state = 'idle'
            throw error
          }
          if (closed) {
            // Shutdown diminta saat connect berjalan: jangan retry.
            throw new SessionFatalError('sesi ditutup saat connect', {
              reason: error?.reason
            })
          }
          if (error?.code === 'CONNECT_TIMEOUT') {
            // Batalkan connect yang masih menggantung agar percobaan
            // berikutnya tidak menumpuk di promise yang sama.
            try {
              await client.disconnect()
            } catch {}
          }
          const fatal =
            error?.isLogout || error?.fatal || isFatalReason(error?.reason) || attempt >= maxConnectAttempts
          if (fatal) {
            state = 'closed'
            throw new SessionFatalError(error?.message ?? String(error), {
              reason: error?.reason,
              isLogout: Boolean(error?.isLogout)
            })
          }
          const delayMs = 1_000 * 2 ** attempt
          logger.warn?.(`[wa] connect gagal (${error?.message ?? error}); ulangi dalam ${delayMs}ms`)
          await wait(delayMs)
        }
      }
    },
    /** Kirim teks ke JID channel (@newsletter) atau chat biasa. */
    async send(target, text) {
      if (state !== 'open') {
        throw new Error(`koneksi WhatsApp belum siap (state=${state})`)
      }
      return target.endsWith('@newsletter')
        ? client.newsletter.send(target, text)
        : client.message.send(target, text)
    },
    /** Shutdown berurutan: disconnect lalu checkpoint/close store. */
    async close() {
      if (closed) return
      closed = true
      state = 'closed'
      controller.stop()
      client.off('connection', onConnection)
      try {
        await client.disconnect()
      } catch (error) {
        logger.warn?.(`[wa] disconnect gagal: ${error?.message ?? error}`)
      }
      if (store?.destroy) {
        try {
          await store.destroy()
        } catch (error) {
          logger.warn?.(`[state] store gagal ditutup: ${error?.message ?? error}`)
        }
      }
      emit('closed')
    }
  }
}
