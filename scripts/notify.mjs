#!/usr/bin/env node
/**
 * notify.mjs: orkestrasi satu run.
 * fetch events -> filter -> dedupe -> connect WA -> kirim -> update state.
 *
 * Env yang dibutuhkan:
 *   GH_PAT            token GitHub (wajib)
 *   GH_USER           default LT-SYAII
 *   WA_TARGET_JID     default 120363428696297330@newsletter
 *   WA_LOG_LEVEL      default info (level log library zapo/pino)
 *
 * Flag: --dry-run  (cetak pesan, tidak connect/kirim/update state)
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fetchUserEvents, GitHubApiError } from '../lib/github.mjs'
import { normalizeEvents, formatMessage } from '../lib/format.mjs'
import { splitFresh, mergeSeen, parseState, serializeState } from '../lib/dedupe.mjs'
import { waitForConnection, isFatalReason } from '../lib/connection.mjs'
import { STATE_DIR, hardenStateFile } from '../lib/wa-client.mjs'

const SEEN_FILE = resolve(STATE_DIR, 'seen.json')
const DEFAULT_TARGET = '120363428696297330@newsletter'
const CONNECT_TIMEOUT_MS = 60_000

const dryRun = process.argv.includes('--dry-run')

/** Log operasional ke terminal dengan prefix scope. Tanpa secret/PII. */
function log(scope, ...args) {
  console.log(new Date().toISOString(), `[${scope}]`, ...args)
}

/** Durasi ms sejak `started` dengan satu desimal. */
function elapsed(started) {
  return `${(performance.now() - started).toFixed(1)}ms`
}

function maskJid(jid) {
  if (!jid) return '?'
  const [user, server] = jid.split('@')
  if (server === 'newsletter') return `${user.slice(0, 8)}…@newsletter`
  if ((user ?? '').length <= 6) return `${user?.slice(0, 2)}…@${server}`
  return `${user.slice(0, 6)}…@${server}`
}

/** Ringkas jumlah event per jenis untuk log, mis. "push=2 pr=1 release=1". */
function typeSummary(events) {
  const counts = new Map()
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1)
  if (counts.size === 0) return '-'
  return [...counts.entries()]
    .map(([type, count]) => `${type.replace(/Event$/, '').toLowerCase()}=${count}`)
    .join(' ')
}

function readSeen() {
  if (!existsSync(SEEN_FILE)) return { ids: [], etag: undefined, exists: false }
  return { ...parseState(readFileSync(SEEN_FILE, 'utf8')), exists: true }
}

function writeSeen(state) {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(SEEN_FILE, serializeState(state))
}

/**
 * Connect dengan retry berbackoff (docs reconnection): aman diulang selama
 * bukan logout/fatal. Maksimal `maxAttempts` percobaan per run.
 */
async function connectWithRetry(client, maxAttempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    log('wa', `connect percobaan ${attempt}/${maxAttempts}…`)
    const waiter = waitForConnection(client, { timeoutMs: CONNECT_TIMEOUT_MS })
    try {
      await client.connect()
      if (!client.getCredentials()?.meJid) {
        const error = new Error('sesi WhatsApp belum di-pair: jalankan npm start lalu ulangi')
        error.fatal = true
        throw error
      }
      const openEvent = await waiter.promise
      log('wa', `connection open (isNewLogin=${Boolean(openEvent?.isNewLogin)})`)
      return openEvent
    } catch (error) {
      waiter.cancel()
      const fatal = error.fatal || error.isLogout || isFatalReason(error.reason) || attempt >= maxAttempts
      if (fatal) {
        log('wa', `connect gagal fatal (${error.reason ?? error.message}) - tidak di-retry`)
        throw error
      }
      const delayMs = 1000 * 2 ** attempt
      log(
        'wa',
        `connect gagal (${error.message}), ulangi dalam ${delayMs}ms (percobaan ${attempt + 1}/${maxAttempts})`
      )
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

async function sendWhatsApp(text) {
  const { createWaClient, createWaStore, hardenStateFile } = await import('../lib/wa-client.mjs')
  const { createPinoLogger } = await import('zapo-js')

  const logger = await createPinoLogger({
    level: process.env.WA_LOG_LEVEL ?? 'info',
    pretty: false
  })
  const store = createWaStore()
  const client = createWaClient({ store, logger })
  const target = process.env.WA_TARGET_JID || DEFAULT_TARGET
  const method = target.endsWith('@newsletter') ? 'newsletter.send' : 'message.send'

  try {
    const connectStarted = performance.now()
    await connectWithRetry(client)
    hardenStateFile()
    log('wa', `terhubung sebagai ${maskJid(client.getCredentials()?.meJid)} (${elapsed(connectStarted)})`)

    log('wa', `kirim ${text.length} karakter ke ${maskJid(target)} via ${method}`)
    const sendStarted = performance.now()
    const result = target.endsWith('@newsletter')
      ? await client.newsletter.send(target, text)
      : await client.message.send(target, text)
    log(
      'wa',
      `terkirim id=${result?.id ?? '?'} attempts=${result?.attempts ?? '?'} (${elapsed(sendStarted)})`
    )
    return result
  } finally {
    try {
      await client.disconnect()
      log('wa', 'disconnect selesai (kredensial tetap tersimpan)')
    } catch (error) {
      log('wa', 'peringatan: disconnect gagal:', error?.message ?? error)
    }
    try {
      // Checkpoint WAL ke state.sqlite sebelum proses keluar (seed/cache).
      await store.destroy()
      log('state', `store ditutup, ${STATE_DIR}/state.sqlite ter-checkpoint`)
    } catch (error) {
      log('state', 'peringatan: store gagal ditutup:', error?.message ?? error)
    }
    hardenStateFile()
  }
}

async function main() {
  const user = process.env.GH_USER || 'LT-SYAII'
  const token = process.env.GH_PAT
  const target = process.env.WA_TARGET_JID || DEFAULT_TARGET
  if (!token) throw new Error('GH_PAT belum diset')

  log(
    'config',
    `user=${user} target=${maskJid(target)} dryRun=${dryRun} state=${STATE_DIR}`
  )
  log(
    'config',
    `trigger=${process.env.GITHUB_EVENT_NAME ?? 'lokal'} run=${process.env.GITHUB_RUN_ID ?? '-'} bootstrapSend=${process.env.BOOTSTRAP_SEND === '1'}`
  )

  const state = readSeen()
  log(
    'state',
    `${state.ids.length} id tersimpan, etag ${state.etag ? 'ada' : 'kosong'}${state.exists ? '' : ' (first run)'}`
  )

  log('github', `GET /users/${user}/events?per_page=100${state.etag ? ' (if-none-match)' : ''}`)
  const fetchStarted = performance.now()
  let result
  try {
    result = await fetchUserEvents({ username: user, token, etag: state.etag })
  } catch (error) {
    log('github', `gagal setelah ${elapsed(fetchStarted)}: ${error.message}`)
    if (error instanceof GitHubApiError && error.body) log('github', 'body:', error.body)
    throw error
  }
  const rate = result.rateLimit
  const rateText = rate?.remaining ? ` rate=${rate.remaining}/${rate.limit}` : ''
  if (result.notModified) {
    log('github', `304 not modified (${elapsed(fetchStarted)})${rateText} - tidak ada perubahan`)
    return
  }
  log('github', `${result.status} OK (${elapsed(fetchStarted)}) - ${result.events.length} event mentah${rateText}`)

  const normalized = normalizeEvents(result.events)
  log('filter', `${normalized.length} menarik dari ${result.events.length} mentah (${typeSummary(normalized)})`)

  // Run pertama (belum ada state): jangan banjiri channel dengan event lama.
  // Catat semua id sebagai "sudah terkirim" lalu keluar. Override: BOOTSTRAP_SEND=1.
  if (!state.exists && process.env.BOOTSTRAP_SEND !== '1') {
    const ids = mergeSeen(normalized.map((event) => event.id), [])
    if (!dryRun) {
      writeSeen({ ids, etag: result.etag })
      log('bootstrap', `${ids.length} event lama ditandai terkirim tanpa dikirim, state tersimpan`)
    } else {
      log('bootstrap', `${ids.length} event lama akan ditandai terkirim (dry-run: state tidak ditulis)`)
    }
    return
  }

  const fresh = splitFresh(normalized, state.ids)
  log('dedupe', `${fresh.length} baru dari ${normalized.length} menarik (${state.ids.length} id tersimpan)`)
  for (const event of fresh) {
    log('event', `+ ${event.type} · ${event.repo} · id=${event.id} · ${event.url ?? '-'}`)
  }

  if (fresh.length === 0) {
    writeSeen({ ids: state.ids, etag: result.etag })
    log('state', 'etag diperbarui, selesai tanpa connect WhatsApp')
    return
  }

  const message = formatMessage(fresh, { user })
  log('format', `${message.length} karakter, ${message.split('\n').length} baris`)

  if (dryRun) {
    log('dry-run', 'tidak connect/kirim/update state')
    console.log('--- pesan ---')
    console.log(message)
    console.log('--- akhir ---')
    return
  }

  await sendWhatsApp(message)

  // State hanya diperbarui setelah kirim sukses (at-least-once).
  const nextIds = mergeSeen(fresh.map((event) => event.id), state.ids)
  writeSeen({ ids: nextIds, etag: result.etag })
  log('state', `${nextIds.length} id tersimpan, etag diperbarui`)
}

main().catch((error) => {
  if (error?.isLogout) {
    console.error('LOGOUT terdeteksi: sesi WhatsApp tidak valid, perlu pairing ulang.')
  }
  console.error('gagal:', error?.stack ?? error)
  process.exitCode = 1
})
