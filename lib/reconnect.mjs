import { FATAL_REASONS, computeReconnectDelay } from './connection.mjs'

/**
 * Reconnect berbackoff minimal untuk sesi keep-alive (pola botwa).
 *
 * Hanya menangani event `connection` setelah sesi benar-benar running:
 * close non-fatal dijadwalkan ulang, close fatal/logout dilaporkan lewat
 * `onFatal`, dan percobaan di-reset setiap kali `open`.
 *
 * Setiap percobaan reconnect punya batas waktu untuk melihat `open`. Bila
 * `client.connect()` resolve tetapi tidak ada event open/close (mis. socket
 * diam), controller tidak boleh menggantung: percobaan berikutnya dijadwalkan.
 */
export function createReconnectController({
  client,
  maxAttempts = 8,
  baseMs = 2_000,
  maxMs = 30_000,
  openTimeoutMs = 30_000,
  onFatal = () => {},
  onSchedule = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  random = Math.random
}) {
  let attempts = 0
  let timer = null
  let openTimer = null
  let isOpen = false
  let stopped = false

  const clearOpenTimer = () => {
    if (openTimer) clearTimer(openTimer)
    openTimer = null
  }

  const stop = () => {
    stopped = true
    if (timer) clearTimer(timer)
    timer = null
    clearOpenTimer()
  }

  const fatal = (reason, message, { isLogout = false } = {}) => {
    stop()
    const error = new Error(message)
    error.reason = reason
    error.isLogout = isLogout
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
      // Satu batas waktu untuk keseluruhan percobaan: client.connect() bisa
      // menggantung (socket diam) dan tidak boleh menahan percobaan berikutnya.
      const deadline = Date.now() + openTimeoutMs
      let attemptTimer
      const timeout = new Promise((_, reject) => {
        attemptTimer = setTimer(() => {
          const error = new Error(`timeout ${openTimeoutMs}ms menunggu reconnect`)
          error.code = 'CONNECT_TIMEOUT'
          reject(error)
        }, openTimeoutMs)
      })
      timeout.catch(() => {}) // dikonsumsi via race
      const connectPromise = client.connect()
      connectPromise.catch(() => {}) // rejection telat setelah timeout tidak bocor
      try {
        await Promise.race([connectPromise, timeout])
        if (stopped || isOpen) return
        // Sisa waktu yang sama dipakai untuk menunggu open.
        const remainingMs = Math.max(1, deadline - Date.now())
        openTimer = setTimer(() => {
          openTimer = null
          if (stopped || isOpen) return
          schedule('open_timeout')
        }, remainingMs)
      } catch (error) {
        if (stopped) return
        const errorReason = String(error?.reason ?? error?.message ?? 'connect_error')
        if (error?.isLogout || error?.fatal || FATAL_REASONS.has(errorReason)) {
          fatal(errorReason, `reconnect gagal fatal: ${error?.message ?? error}`)
          return
        }
        if (error?.code === 'CONNECT_TIMEOUT') {
          // Batalkan connect yang menggantung supaya tidak menumpuk.
          try {
            await client.disconnect()
          } catch {}
          schedule('connect_timeout')
          return
        }
        schedule(errorReason)
      } finally {
        clearTimer(attemptTimer)
      }
    }, delayMs)
  }

  const handleConnection = (event) => {
    if (stopped) return
    if (event?.status === 'open') {
      isOpen = true
      clearOpenTimer()
      attempts = 0
      return
    }
    if (event?.status !== 'close') return
    isOpen = false
    clearOpenTimer()
    if (event.isLogout) {
      fatal(event.reason, 'Device di-logout/unlink dari HP. Pairing ulang diperlukan.', { isLogout: true })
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
