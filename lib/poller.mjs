/**
 * Penjadwal polling untuk daemon.
 *
 * Satu siklus pada satu waktu: siklus berikutnya baru dijadwalkan setelah
 * siklus sebelumnya selesai, sehingga tidak pernah ada overlap.
 */
export function createPoller({
  intervalMs,
  run,
  onError = () => {},
  immediate = true,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  if (typeof run !== 'function') throw new Error('run wajib berupa fungsi')
  if (!Number.isInteger(intervalMs) || intervalMs <= 0) {
    throw new Error('intervalMs harus bilangan bulat positif')
  }

  let timer = null
  let stopped = true
  let inFlight = null

  const schedule = () => {
    if (stopped) return
    timer = setTimer(() => {
      timer = null
      void tick()
    }, intervalMs)
  }

  const tick = async () => {
    if (stopped) return
    if (inFlight) {
      onError(new Error('siklus sebelumnya masih berjalan; siklus ini dilewati'))
      schedule()
      return
    }
    inFlight = (async () => {
      try {
        await run()
      } catch (error) {
        onError(error)
      } finally {
        inFlight = null
      }
    })()
    await inFlight
    schedule()
  }

  return {
    start() {
      if (!stopped) return
      stopped = false
      if (immediate) void tick()
      else schedule()
    },
    /** Hentikan penjadwalan dan tunggu siklus yang sedang berjalan selesai. */
    async stop() {
      stopped = true
      if (timer) clearTimer(timer)
      timer = null
      if (inFlight) await inFlight
    },
    get active() {
      return !stopped
    },
    get running() {
      return Boolean(inFlight)
    }
  }
}
