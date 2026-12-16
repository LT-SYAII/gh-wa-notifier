/**
 * Helper alur pairing yang bisa dites tanpa WhatsApp asli.
 *
 * `client` cukup menyediakan `on`/`off` (EventEmitter) dan memancarkan event
 * zapo: `auth_paired` dan `connection` (`open`/`close`).
 */

/**
 * Tunggu `auth_paired`. Close 515 (`stream_error_force_login`) adalah
 * reconnect rutin setelah pairing, bukan kegagalan. `isStopped` dipakai agar
 * shutdown yang kita mulai sendiri tidak dilaporkan sebagai error.
 */
export function waitForPairing(client, { isStopped = () => false } = {}) {
  return new Promise((resolve, reject) => {
    const cleanup = (fn) => {
      client.off('auth_paired', onPaired)
      client.off('connection', onConnection)
      fn()
    }
    const onPaired = ({ credentials }) => cleanup(() => resolve(credentials))
    const onConnection = (event) => {
      if (isStopped()) return
      if (event.status !== 'close') return
      // 515 = reconnect rutin setelah pairing; library yang menyelesaikannya.
      if (event.reason === 'stream_error_force_login') return
      const error = new Error(
        event.isLogout
          ? 'device di-logout/unlink dari HP saat pairing'
          : `koneksi ditutup saat pairing (${event.reason})`
      )
      error.reason = event.reason
      error.isLogout = event.isLogout
      cleanup(() => reject(error))
    }
    client.on('auth_paired', onPaired)
    client.on('connection', onConnection)
  })
}

/**
 * Tunggu reconnect pasca-pairing. Menurut docs zapo, pairing belum tuntas
 * saat `auth_paired`: server mengirim 515, client reconnect dan login sebagai
 * registered device, lalu memancarkan `connection` open dengan
 * `isNewLogin: true`. Jangan tutup socket sebelum event itu.
 *
 * Listener dipasang langsung, tetapi timer baru aktif setelah `startAfter`
 * resolve (biasanya `auth_paired`) supaya waktu memasukkan kode di HP tidak
 * ikut dihitung. Resolve `true` bila reconnect terlihat, `false` bila timeout.
 */
export function waitPostPairReconnect(client, { timeoutMs = 30_000, startAfter } = {}) {
  return new Promise((resolve) => {
    let timer = null
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      client.off('connection', onConnection)
      resolve(value)
    }
    const onConnection = (event) => {
      if (event.status === 'open' && event.isNewLogin) finish(true)
    }
    client.on('connection', onConnection)
    const arm = () => {
      if (settled) return
      timer = setTimeout(() => finish(false), timeoutMs)
    }
    if (startAfter) startAfter.then(arm, () => {})
    else arm()
  })
}
