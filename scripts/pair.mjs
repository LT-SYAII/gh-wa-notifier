#!/usr/bin/env node
/**
 * pair.mjs: pairing WhatsApp sekali, lalu menjaga sesi tetap hidup.
 *
 * Cara pakai:
 *   npm start                            # interaktif: tanya nomor / scan QR
 *   PAIR_PHONE=628123456789 npm run pair   # tanpa prompt (non-interaktif)
 *   npm start -- --once                  # keluar setelah pairing/sesi aktif
 *
 * State ditulis ke .state/state.sqlite (sessionId sama dengan produksi).
 * JANGAN jalankan di GitHub Actions.
 */
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import qrcode from 'qrcode-terminal'
import { createWaClient, createWaStore, hardenStateFile } from '../lib/wa-client.mjs'
import { waitForPairing, waitPostPairReconnect } from '../lib/pairing.mjs'
import { createReconnectController } from '../lib/reconnect.mjs'

const PAIR_TIMEOUT_MS = 10 * 60_000
const POST_PAIR_TIMEOUT_MS = 60_000
const MAX_RECONNECT_ATTEMPTS = 8
// `--once` berguna untuk script: berhenti setelah sesi aktif / pairing selesai.
const keepAlive = !process.argv.includes('--once')

// Satu-satunya warning runtime zapo yang tidak informatif untuk pengguna.
const originalEmitWarning = process.emitWarning
process.emitWarning = (warning, ...args) => {
  const text = typeof warning === 'string' ? warning : (warning?.message ?? '')
  if (text.includes('WebSocket over HTTP2 is experimental')) return
  return originalEmitWarning.call(process, warning, ...args)
}

/** Validasi nomor seperti botwa: 7-15 digit, kode negara ikut. */
function normalizePhone(raw) {
  const digits = String(raw ?? '').replace(/[^\d]/g, '')
  if (!digits) return ''
  if (digits.length < 7 || digits.length > 15) {
    throw new Error('Nomor WhatsApp harus 7-15 digit dengan kode negara (contoh 628123456789).')
  }
  return digits
}

/** Tanya nomor lewat readline (TTY) atau env; kosong berarti pakai QR. */
async function askPhone() {
  const fromEnv = normalizePhone(process.env.PAIR_PHONE)
  if (fromEnv) return fromEnv
  if (!stdin.isTTY) return ''
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    for (;;) {
      const answer = await rl.question(
        'Nomor WhatsApp untuk pairing code (contoh 628123456789, kosongkan untuk scan QR): '
      )
      try {
        return normalizePhone(answer)
      } catch (error) {
        console.log(`⚠️ ${error.message}`)
      }
    }
  } finally {
    rl.close()
  }
}

let done = false
let phase = 'pairing' // pairing | running | closing

const logger = {
  level: 'warn',
  trace() {},
  debug() {},
  info() {},
  warn: (...args) => {
    if (!done) console.warn(...args)
  },
  error: (...args) => {
    if (!done) console.error(...args)
  },
  child() {
    return this
  }
}

const store = createWaStore()
const client = createWaClient({ store, logger })

const reconnect = createReconnectController({
  client,
  maxAttempts: MAX_RECONNECT_ATTEMPTS,
  onSchedule: ({ attempt, maxAttempts, delayMs, reason }) => {
    console.log(
      `koneksi terputus (${reason}); reconnect ${attempt}/${maxAttempts} dalam ${delayMs}ms…`
    )
  },
  onFatal: (error) => {
    void finish(1, error.message)
  }
})

async function finish(code, message) {
  if (done) return
  done = true
  phase = 'closing'
  reconnect.stop()
  if (message) console.log(message)
  try {
    await client.disconnect()
  } catch {}
  // Tutup store: SQLite men-checkpoint WAL ke state.sqlite saat koneksi
  // terakhir ditutup. Tanpa ini kredensial terbaru bisa hanya ada di -wal,
  // dan seed Actions (yang hanya mengenkripsi state.sqlite) kehilangan data.
  try {
    await store.destroy()
  } catch {}
  hardenStateFile()
  process.exit(code)
}

let codeRequested = false

/** Minta pairing code sekali; dipicu QR pertama atau auth_pairing_required. */
async function requestCode(reason = '') {
  if (!phone || codeRequested) return
  codeRequested = true
  try {
    const code = await client.auth.requestPairingCode(phone)
    const formatted = code.match(/.{1,4}/g)?.join('-') ?? code
    console.log(`\nKode pairing: ${formatted}`)
    console.log('Di HP: WhatsApp -> Perangkat tertaut -> Tautkan dengan nomor telepon.\n')
    if (reason) console.log(`(${reason})`)
  } catch (error) {
    codeRequested = false
    console.error('gagal minta pairing code:', error?.message ?? error)
  }
}

// Pola botwa: cek kredensial tersimpan dulu, baru tanya nomor bila belum paired.
await client.auth.loadOrCreateCredentials()
const sessionRegistered = client.getState().registered
const phone = sessionRegistered ? '' : await askPhone()

client.on('auth_qr', async ({ qr, ttlMs }) => {
  if (phone) {
    // Nomor sudah diisi: jangan tampilkan QR, minta kode pairing.
    await requestCode()
    return
  }
  console.log(`\nScan QR ini (berlaku ${Math.round(ttlMs / 1000)} dtk):\n`)
  qrcode.generate(qr, { small: true })
})

client.on('auth_pairing_required', async ({ forceManual }) => {
  if (!phone) {
    console.log('Dibutuhkan input pairing. Scan QR di atas, atau jalankan ulang dengan nomor.')
    return
  }
  // Docs: forceManual berarti kode lama dibuang server; minta kode baru.
  if (forceManual) codeRequested = false
  await requestCode(forceManual ? 'server meminta kode manual baru' : '')
})

client.on('auth_pairing_code', ({ code }) => {
  console.log('Kode pairing dari server:', code)
})

client.on('auth_passkey_required', ({ hasSigner }) => {
  if (hasSigner) {
    console.log('Server meminta passkey; melanjutkan handshake…')
  } else {
    console.log(
      'Akun ini mewajibkan passkey untuk menautkan perangkat. Pairing headless tidak bisa diselesaikan; tautkan dari perangkat yang punya passkey akunmu.'
    )
  }
})

client.on('auth_paired', ({ credentials }) => {
  console.log('\nBerhasil pairing sebagai', credentials?.meJid ?? '(jid tidak diketahui)')
  console.log('State tersimpan di .state/state.sqlite')
  hardenStateFile()
})

client.on('connection', (event) => {
  if (done) return // shutdown yang kita mulai sendiri
  if (event.status === 'close') {
    // 515 saat pairing adalah reconnect rutin library, bukan masalah.
    if (phase === 'pairing' && event.reason === 'stream_error_force_login') return
    console.log('koneksi ditutup:', event.reason, 'isLogout:', event.isLogout)
    if (phase !== 'running') return
  }
  // Saat running, controller yang memutuskan reconnect/fatal.
  if (phase === 'running') reconnect.handleConnection(event)
})

const timer = setTimeout(async () => {
  if (phase !== 'pairing') return
  console.error(`pairing timeout ${PAIR_TIMEOUT_MS / 1000} dtk, keluar.`)
  await finish(1)
}, PAIR_TIMEOUT_MS)

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await finish(0, 'dihentikan.')
  })
}

/** Tahan proses tetap hidup sampai sinyal/exit (mode keep-alive). */
function keepRunning() {
  return new Promise(() => {})
}

// Dipasang sebelum connect() supaya event pairing/reconnect tidak terlewat.
const paired = waitForPairing(client, { isStopped: () => done })
paired.catch(() => {}) // di-await nanti; ini mencegah unhandled rejection
const postPairReconnect = waitPostPairReconnect(client, {
  startAfter: paired,
  timeoutMs: POST_PAIR_TIMEOUT_MS
})

console.log('Menghubungkan untuk pairing…')
try {
  await client.connect()
  const existing = client.getCredentials()?.meJid
  if (existing) {
    clearTimeout(timer)
    phase = 'running'
    console.log(`Sesi tersimpan aktif sebagai ${existing}.`)
    if (!keepAlive) await finish(0)
    else console.log('Sesi berjalan. Tekan Ctrl+C untuk keluar.')
  } else {
    console.log('Menunggu QR / kode pairing…')
    const credentials = await paired
    console.log('Menunggu reconnect pasca-pairing (registered) sebelum menutup koneksi…')
    console.log('Jangan tutup terminal sampai muncul "Sesi aktif".')
    const reconnected = await postPairReconnect
    if (!reconnected) {
      console.error(
        `pairing belum selesai: reconnect pasca-pairing (isNewLogin) tidak terlihat dalam ${POST_PAIR_TIMEOUT_MS / 1000} dtk.`
      )
      console.error('Hapus device yang gagal di HP, lalu jalankan npm start lagi.')
      await finish(1)
    } else {
      clearTimeout(timer)
      phase = 'running'
      console.log(`Sesi aktif sebagai ${credentials?.meJid ?? '(jid tidak diketahui)'}.`)
      if (!keepAlive) await finish(0)
      else console.log('Sesi berjalan. Tekan Ctrl+C untuk keluar.')
    }
  }
  if (keepAlive) await keepRunning()
} catch (error) {
  clearTimeout(timer)
  if (!done) {
    if (error?.isLogout) {
      console.error(
        'Sesi tersimpan sudah di-logout dari HP. Hapus .state/ lalu jalankan npm start untuk pairing ulang.'
      )
    }
    const reason = error?.reason
    if (reason === 'failure_not_authorized' || reason === 'failure_locked') {
      console.error(
        'Sesi tersimpan sudah tidak valid di server. Hapus .state/ lalu jalankan npm start untuk pairing ulang.'
      )
    }
    console.error('pairing gagal:', error?.stack ?? error)
    await finish(1)
  }
}
