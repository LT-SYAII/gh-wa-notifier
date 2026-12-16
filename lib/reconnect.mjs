import { FATAL_REASONS, computeReconnectDelay } from './connection.mjs'

/**
 * Reconnect berbackoff minimal untuk sesi keep-alive (pola botwa).
 *
 * Hanya menangani event `connection` setelah sesi benar-benar running:
 * close non-fatal dijadwalkan ulang, close fatal/logout dilaporkan lewat
 * `onFatal`, dan percobaan di-reset setiap kali `open`.
 */
export function createReconnectController({
  client,
  maxAttempts = 8,
  baseMs = 2_000,
  maxMs = 30_000,
  onFatal = () => {},
  onSchedule = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  random = Math.random
}) {
  let attempts = 0
  let timer = null
  let stopped = false

  const stop = () => {
    stopped = true
    if (timer) clearTimer(timer)
    timer = null
  }

  const fatal = (reason, message) => {
    stop()
    const error = new Error(message)
    error.reason = reason
    onFatal(error)
  }

  const schedule = (reason) => {
    if (stopped || timer) return
    if (attempts >= maxAttempts) {
      fatal(reason, `reconnect menyerah setelah ${maxAttempts} percobaan (alasan terakhir: ${reason})`)
      return
    }
    attempts += 1
    const baseDelay = computeReconnectDelay(attempts, { baseMs, maxMs })
    // Jitter 50-100% agar banyak instance tidak reconnect serentak.
    const delayMs = Math.round(baseDelay * (0.5 + random() / 2))
    onSchedule({ attempt: attempts, maxAttempts, delayMs, reason })
    timer = setTimer(async () => {
      timer = null
      if (stopped) return
      try {
        await client.connect()
      } catch (error) {
        if (stopped) return
        const errorReason = String(error?.reason ?? error?.message ?? 'connect_error')
        if (error?.isLogout || error?.fatal || FATAL_REASONS.has(errorReason)) {
          fatal(errorReason, `reconnect gagal fatal: ${error?.message ?? error}`)
          return
        }
        schedule(errorReason)
      }
    }, delayMs)
  }

  const handleConnection = (event) => {
    if (stopped) return
    if (event?.status === 'open') {
      attempts = 0
      return
    }
    if (event?.status !== 'close') return
    if (event.isLogout) {
      fatal(event.reason, 'Device di-logout/unlink dari HP. Pairing ulang diperlukan.')
      return
    }
    if (FATAL_REASONS.has(String(event.reason ?? ''))) {
      fatal(event.reason, `Disconnect fatal (${event.reason}). Pairing ulang diperlukan.`)
      return
    }
    if (event.reason === 'client_disconnected') return // shutdown sendiri
    schedule(event.reason)
  }

  return {
    handleConnection,
    schedule,
    stop,
    get attempts() {
      return attempts
    }
  }
}
