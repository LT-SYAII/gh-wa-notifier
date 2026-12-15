#!/usr/bin/env node
/**
 * notify.mjs: orkestrasi satu run.
 * fetch events -> filter -> dedupe -> connect WA -> kirim -> update state.
 *
 * Env yang dibutuhkan:
 *   GH_PAT            token GitHub (wajib)
 *   GH_USER           default LT-SYAII
 *   WA_TARGET_JID     default 120363428696297330@newsletter
 *   WA_LOG_LEVEL      default info
 *
 * Flag: --dry-run  (cetak pesan, tidak connect/kirim/update state)
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fetchUserEvents, GitHubApiError } from '../lib/github.mjs'
import { normalizeEvents, formatMessage } from '../lib/format.mjs'
import { splitFresh, mergeSeen, parseState, serializeState } from '../lib/dedupe.mjs'
import { STATE_DIR } from '../lib/wa-client.mjs'

const SEEN_FILE = resolve(STATE_DIR, 'seen.json')
const DEFAULT_TARGET = '120363428696297330@newsletter'
const CONNECT_TIMEOUT_MS = 60_000

const dryRun = process.argv.includes('--dry-run')

function log(...args) {
  console.log(new Date().toISOString(), ...args)
}

function maskJid(jid) {
  if (!jid) return '?'
  const [user, server] = jid.split('@')
  if (server === 'newsletter') return `${user.slice(0, 8)}…@newsletter`
  if ((user ?? '').length <= 6) return `${user?.slice(0, 2)}…@${server}`
  return `${user.slice(0, 6)}…@${server}`
}

function readSeen() {
  if (!existsSync(SEEN_FILE)) return { ids: [], etag: undefined }
  return parseState(readFileSync(SEEN_FILE, 'utf8'))
}

function writeSeen(state) {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(SEEN_FILE, serializeState(state))
}

/** Tunggu event `open` atau `close` sesuai batas waktu. */
function waitForConnection(client, { isPairing = false } = {}) {
  return new Promise((resolvePromise, reject) => {
    let settled = false
    const finish = (event) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      client.off('connection', onConnection)
      if (event.status === 'open') {
        resolvePromise(event)
        return
      }
      const error = new Error(
        `koneksi WhatsApp ditutup (${event.reason}, isLogout=${event.isLogout})`
      )
      error.isLogout = event.isLogout
      error.reason = event.reason
      reject(error)
    }
    const onConnection = (event) => {
      if (event.status === 'close' || (!isPairing && event.status === 'open')) finish(event)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      client.off('connection', onConnection)
      reject(new Error(`timeout ${CONNECT_TIMEOUT_MS}ms menunggu koneksi WhatsApp`))
    }, CONNECT_TIMEOUT_MS)
    client.on('connection', onConnection)
  })
}

const FATAL_REASONS = new Set([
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

/**
 * Connect dengan retry berbackoff (docs reconnection): aman diulang selama
 * bukan logout/fatal. Maksimal `maxAttempts` percobaan per run.
 */
async function connectWithRetry(client, maxAttempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const open = waitForConnection(client)
      await client.connect()
      return await open
    } catch (error) {
      const reason = error.reason
      const fatal = error.isLogout || FATAL_REASONS.has(reason) || attempt >= maxAttempts
      if (fatal) throw error
      const delayMs = 1000 * 2 ** attempt
      log(`connect gagal (${error.message}), ulangi dalam ${delayMs}ms (percobaan ${attempt + 1}/${maxAttempts})`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

async function sendWhatsApp(text) {
  const { createWaClient } = await import('../lib/wa-client.mjs')
  const { createPinoLogger } = await import('zapo-js')

  const logger = await createPinoLogger({
    level: process.env.WA_LOG_LEVEL ?? 'info',
    pretty: false
  })
  const client = createWaClient({ logger })
  const target = process.env.WA_TARGET_JID || DEFAULT_TARGET

  try {
    log('connect ke WhatsApp…')
    await connectWithRetry(client)
    log('terhubung, mengirim ke', maskJid(target))

    const result = target.endsWith('@newsletter')
      ? await client.newsletter.send(target, text)
      : await client.message.send(target, text)

    log('terkirim, id pesan:', result?.id ?? '?')
    return result
  } finally {
    try {
      await client.disconnect()
      log('disconnect selesai')
    } catch (error) {
      log('peringatan: disconnect gagal:', error?.message ?? error)
    }
  }
}

async function main() {
  const user = process.env.GH_USER || 'LT-SYAII'
  const token = process.env.GH_PAT
  if (!token) throw new Error('GH_PAT belum diset')

  const state = readSeen()
  log(`fetch events ${user} (etag: ${state.etag ? 'ada' : 'kosong'})`)
  let result
  try {
    result = await fetchUserEvents({ username: user, token, etag: state.etag })
  } catch (error) {
    if (error instanceof GitHubApiError) {
      log('GitHub API gagal:', error.message)
      if (error.body) log('body:', error.body)
    }
    throw error
  }

  if (result.notModified) {
    log('events tidak berubah (304), selesai')
    return
  }

  const normalized = normalizeEvents(result.events)

  // Run pertama (belum ada state): jangan banjiri channel dengan event lama.
  // Catat semua id sebagai "sudah terkirim" lalu keluar. Override: BOOTSTRAP_SEND=1.
  if (!existsSync(SEEN_FILE) && process.env.BOOTSTRAP_SEND !== '1') {
    if (!dryRun) {
      writeSeen({
        ids: mergeSeen(normalized.map((event) => event.id), []),
        etag: result.etag
      })
    }
    log(`bootstrap: ${normalized.length} event lama ditandai terkirim tanpa dikirim. Selesai.`)
    return
  }

  const fresh = splitFresh(normalized, state.ids)
  log(`event: ${result.events.length} mentah, ${normalized.length} menarik, ${fresh.length} baru`)

  if (fresh.length === 0) {
    writeSeen({ ids: state.ids, etag: result.etag })
    log('tidak ada aktivitas baru, selesai tanpa connect WhatsApp')
    return
  }

  const message = formatMessage(fresh, { user })

  if (dryRun) {
    log('--- DRY RUN, pesan yang akan dikirim ---')
    console.log(message)
    log('--- akhir pesan ---')
    return
  }

  await sendWhatsApp(message)

  // State hanya diperbarui setelah kirim sukses (at-least-once).
  writeSeen({
    ids: mergeSeen(fresh.map((event) => event.id), state.ids),
    etag: result.etag
  })
  log('state tersimpan')
}

main().catch((error) => {
  if (error?.isLogout) {
    console.error('LOGOUT terdeteksi: sesi WhatsApp tidak valid, perlu pairing ulang.')
  }
  console.error('gagal:', error?.stack ?? error)
  process.exitCode = 1
})
