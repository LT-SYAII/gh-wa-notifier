import { createPoller } from './poller.mjs'

/**
 * Orkestrator daemon: memiliki urutan start/stop, bukan detail koneksi
 * maupun detail bisnis.
 *
 * start: connect WhatsApp -> mulai polling GitHub.
 * stop : hentikan polling (tunggu siklus aktif) -> tutup sesi + checkpoint.
 *
 * start dan stop bisa berbarengan (mis. SIGTERM saat connect masih jalan):
 * `stopped` dipasang lebih dulu, polling tidak pernah dimulai setelah
 * shutdown diminta, dan sesi hanya ditutup sekali.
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
  let stopping = null

  return {
    get running() {
      return started && !stopped
    },
    async start() {
      if (started || stopped) return
      try {
        await session.connect()
      } catch (error) {
        // Shutdown diminta saat connect berjalan: bukan kegagalan start.
        if (stopped) return
        throw error
      }
      if (stopped) return // jangan mulai polling setelah shutdown diminta
      started = true
      poll.start()
      log('daemon', `polling GitHub tiap ${config.pollIntervalMs}ms`)
    },
    async stop(reason = 'shutdown') {
      if (stopping) return stopping
      stopped = true
      stopping = (async () => {
        await poll.stop()
        await session.close()
        log('daemon', `berhenti (${reason})`)
      })()
      return stopping
    }
  }
}
