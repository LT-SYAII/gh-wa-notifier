import { fetchUserEvents, GitHubApiError } from './github.mjs'
import { formatMessage, normalizeEvents } from './format.mjs'
import { mergeSeen, splitFresh } from './dedupe.mjs'
import { maskJid } from './mask.mjs'
import { stripControls } from './safe-text.mjs'

/**
 * Satu siklus bisnis notifier:
 * fetch -> normalize -> filter -> dedupe -> format -> kirim -> persist.
 *
 * `seen.json` hanya ditulis setelah pengiriman sukses (at-least-once).
 * Pengiriman dan penyimpanan bukan transaksi atomik: crash di antaranya bisa
 * menyebabkan satu pesan terkirim ganda, tetapi tidak kehilangan event.
 */

function typeSummary(events) {
  const counts = new Map()
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1)
  if (counts.size === 0) return '-'
  return [...counts.entries()]
    .map(([type, count]) => `${type.replace(/Event$/, '').toLowerCase()}=${count}`)
    .join(' ')
}

const elapsed = (started) => `${(performance.now() - started).toFixed(1)}ms`

/**
 * @param {object} options
 * @param {ReturnType<import('./config.mjs').loadConfig>} options.config
 * @param {ReturnType<import('./seen-store.mjs').createSeenStore>} options.seenStore
 * @param {(text: string) => Promise<unknown>} options.send
 * @param {typeof fetchUserEvents} [options.fetchEvents]
 * @param {(scope: string, ...args: unknown[]) => void} [options.log]
 */
export function createNotificationCycle({
  config,
  seenStore,
  send,
  fetchEvents = fetchUserEvents,
  log = () => {}
}) {
  let inFlight = false

  async function run() {
    const state = seenStore.read()
    log('state', `${state.ids.length} id tersimpan, etag ${state.etag ? 'ada' : 'kosong'}`)

    log('github', `GET /users/${config.ghUser}/events?per_page=100${state.etag ? ' (if-none-match)' : ''}`)
    const fetchStarted = performance.now()
    let result
    try {
      result = await fetchEvents({ username: config.ghUser, token: config.ghPat, etag: state.etag })
    } catch (error) {
      log('github', `gagal setelah ${elapsed(fetchStarted)}: ${error.message}`)
      if (error instanceof GitHubApiError && error.body) {
        // body dari server: JSON.stringify mencegah pemalsuan baris log.
        log('github', 'body:', JSON.stringify(error.body))
      }
      throw error
    }

    const rate = result.rateLimit
    const rateText = rate?.remaining ? ` rate=${rate.remaining}/${rate.limit}` : ''
    if (result.notModified) {
      log('github', `304 not modified (${elapsed(fetchStarted)})${rateText} - tidak ada perubahan`)
      return { status: 'unchanged' }
    }
    log(
      'github',
      `${result.status} OK (${elapsed(fetchStarted)}) - ${result.events.length} event mentah${rateText}`
    )

    const normalized = normalizeEvents(result.events)
    log(
      'filter',
      `${normalized.length} menarik dari ${result.events.length} mentah (${typeSummary(normalized)})`
    )

    if (!state.exists && !config.bootstrapSend) {
      const ids = mergeSeen(normalized.map((event) => event.id), [])
      if (!config.dryRun) {
        seenStore.write({ ids, etag: result.etag })
        log('bootstrap', `${ids.length} event lama ditandai terkirim tanpa dikirim, state tersimpan`)
      } else {
        log('bootstrap', `${ids.length} event lama akan ditandai terkirim (dry-run: state tidak ditulis)`)
      }
      return { status: 'bootstrap', count: ids.length }
    }

    const fresh = splitFresh(normalized, state.ids)
    log('dedupe', `${fresh.length} baru dari ${normalized.length} menarik (${state.ids.length} id tersimpan)`)
    for (const event of fresh) {
      log(
      'event',
      `+ ${stripControls(event.type)} · ${stripControls(event.repo)} · id=${stripControls(event.id)} · ${stripControls(event.url ?? '-')}`
    )
    }

    if (fresh.length === 0) {
      if (!config.dryRun) seenStore.write({ ids: state.ids, etag: result.etag })
      log('state', 'etag diperbarui, tidak ada aktivitas baru')
      return { status: 'empty' }
    }

    const message = formatMessage(fresh, { user: config.ghUser })
    log('format', `${message.length} karakter, ${message.split('\n').length} baris`)

    if (config.dryRun) {
      log('dry-run', `pesan untuk ${maskJid(config.targetJid)} tidak dikirim`)
      return { status: 'dry', message, count: fresh.length }
    }

    log('wa', `kirim ke ${maskJid(config.targetJid)}`)
    const sendStarted = performance.now()
    await send(message)
    log('wa', `terkirim (${elapsed(sendStarted)})`)

    seenStore.write({
      ids: mergeSeen(fresh.map((event) => event.id), state.ids),
      etag: result.etag
    })
    log('state', 'seen.json tersimpan setelah kirim sukses')
    return { status: 'sent', count: fresh.length }
  }

  return {
    async runOnce() {
      if (inFlight) throw new Error('siklus sebelumnya masih berjalan')
      inFlight = true
      try {
        return await run()
      } finally {
        inFlight = false
      }
    }
  }
}
