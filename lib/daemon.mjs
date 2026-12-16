import { createPoller } from './poller.mjs'

/**
 * Orkestrator daemon: memiliki urutan start/stop, bukan detail koneksi
 * maupun detail bisnis.
 *
 * start: connect WhatsApp -> mulai polling GitHub.
 * stop : hentikan polling (tunggu siklus aktif) -> tutup sesi + checkpoint.
 */
export function createDaemon({ config, session, cycle, poller, log = () => {} }) {
  const poll =
    poller ??
    createPoller({
      intervalMs: config.pollIntervalMs,
      run: () => cycle.runOnce(),
      onError: (error) => log('poll', `siklus gagal: ${error?.message ?? error}`)
    })

  let started = false
  let stopped = false

  return {
    get running() {
      return started && !stopped
    },
    async start() {
      if (started) return
      // Connect dulu; poller tidak boleh jalan tanpa jalur kirim yang siap.
      // `started` baru diset setelah sukses agar lifecycle bisa di-rollback
      // (mis. pairing lalu start ulang) tanpa state setengah jadi.
      await session.connect()
      started = true
      poll.start()
      log('daemon', `polling GitHub tiap ${config.pollIntervalMs}ms`)
    },
    async stop(reason = 'shutdown') {
      if (stopped) return
      stopped = true
      await poll.stop()
      await session.close()
      log('daemon', `berhenti (${reason})`)
    }
  }
}
