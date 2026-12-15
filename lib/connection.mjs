/**
 * Alasan close yang tidak akan pulih dengan reconnect (docs reconnection).
 * Logout/unlink tetap ditangani terpisah lewat `isLogout`.
 */
export const FATAL_REASONS = new Set([
  'stream_error_replaced',
  'stream_error_device_removed',
  'stream_error_force_logout',
  'failure_not_authorized',
  'failure_banned',
  'failure_locked',
  'failure_client_too_old',
  'failure_bad_user_agent',
  'primary_identity_key_change'
])

export function isFatalReason(reason) {
  return FATAL_REASONS.has(String(reason ?? ''))
}

/** Backoff eksponensial berbatas untuk reconnect (2s, 4s, 8s, ... maks 30s). */
export function computeReconnectDelay(attempt, { baseMs = 2_000, maxMs = 30_000 } = {}) {
  const safeAttempt = Math.max(1, Number(attempt) || 1)
  return Math.min(maxMs, baseMs * 2 ** (safeAttempt - 1))
}

/**
 * Waiter event `connection` zapo yang bisa dibatalkan.
 *
 * Listener dipasang sebelum `connect()` supaya event `open` tidak terlewat.
 * Promise selalu diberi handler agar tidak menjadi unhandled rejection saat
 * `connect()` gagal lebih dulu dan waiter dibatalkan.
 */
export function waitForConnection(client, { timeoutMs = 60_000 } = {}) {
  let timer
  let settle
  const onConnection = (event) => {
    if (event.status === 'open') settle(null, event)
    else if (event.status === 'close') settle(event)
  }
  const promise = new Promise((resolve, reject) => {
    settle = (closeEvent, openEvent) => {
      clearTimeout(timer)
      client.off('connection', onConnection)
      if (!closeEvent) {
        resolve(openEvent)
        return
      }
      const error = new Error(
        `koneksi WhatsApp ditutup (${closeEvent.reason}, isLogout=${closeEvent.isLogout})`
      )
      error.isLogout = closeEvent.isLogout
      error.reason = closeEvent.reason
      reject(error)
    }
    timer = setTimeout(() => {
      client.off('connection', onConnection)
      reject(new Error(`timeout ${timeoutMs}ms menunggu koneksi WhatsApp`))
    }, timeoutMs)
    client.on('connection', onConnection)
  })
  promise.catch(() => {}) // ditangani saat di-await; ini mencegah unhandled rejection
  return {
    promise,
    cancel() {
      clearTimeout(timer)
      client.off('connection', onConnection)
    }
  }
}
