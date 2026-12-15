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
