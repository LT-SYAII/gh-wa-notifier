#!/usr/bin/env node
/**
 * pair.mjs: pairing WhatsApp sekali (lokal), lalu keluar.
 *
 * Cara pakai:
 *   npm start                            # interaktif: tanya nomor / scan QR
 *   PAIR_PHONE=628123456789 npm run pair   # tanpa prompt (non-interaktif)
 *
 * State ditulis ke .state/state.sqlite (sessionId sama dengan produksi).
 * JANGAN jalankan di GitHub Actions.
 */
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import qrcode from 'qrcode-terminal'
import { createWaClient } from '../lib/wa-client.mjs'

const PAIR_TIMEOUT_MS = 5 * 60_000

/** Tanya nomor lewat readline (TTY) atau env; kosong berarti pakai QR. */
async function askPhone() {
  const fromEnv = (process.env.PAIR_PHONE ?? '').replace(/[^\d]/g, '')
  if (fromEnv) return fromEnv
  if (!stdin.isTTY) return ''
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    const answer = await rl.question(
      'Nomor WhatsApp untuk pairing code (contoh 628123456789, kosongkan untuk scan QR): '
    )
    return answer.replace(/[^\d]/g, '')
  } finally {
    rl.close()
  }
}

const phone = await askPhone()

let done = false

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

const client = createWaClient({ logger })

async function finish(code, message) {
  if (done) return
  done = true
  if (message) console.log(message)
  try {
    await client.disconnect()
  } catch {}
  process.exit(code)
}

/** Tunggu pairing selesai; connect() bisa resolve sebelum QR/paired dikirim server. */
function waitForPairing() {
  return new Promise((resolve, reject) => {
    client.on('auth_paired', ({ credentials }) => resolve(credentials))
    client.on('connection', (event) => {
      if (done) return // shutdown yang kita mulai sendiri, bukan kegagalan
      if (event.status !== 'close') return
      // 515 (stream_error_force_login) adalah reconnect rutin setelah pairing, bukan fatal.
      if (event.isLogout || event.reason === 'stream_error_force_login') return
      reject(new Error(`koneksi ditutup saat pairing (${event.reason})`))
    })
  })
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
})

client.on('connection', (event) => {
  if (event.status === 'close') {
    console.log('koneksi ditutup:', event.reason, 'isLogout:', event.isLogout)
  }
})

const timer = setTimeout(async () => {
  console.error(`pairing timeout ${PAIR_TIMEOUT_MS / 1000} dtk, keluar.`)
  await finish(1)
}, PAIR_TIMEOUT_MS)

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await finish(0, 'dibatalkan.')
  })
}

/**
 * Menurut docs, pairing belum tuntas saat auth_paired: server mengirim 515,
 * client reconnect dan login sebagai registered device (upload key-index).
 * Jangan tutup socket sebelum itu selesai.
 */
async function waitRegistered(maxMs = 30_000) {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    const state = client.getState()
    if (state.connected && state.registered) return true
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return false
}

console.log('Menghubungkan untuk pairing…')
try {
  await client.connect()
  const existing = client.getCredentials()?.meJid
  if (existing) {
    clearTimeout(timer)
    await finish(0, `Sesi aktif sebagai ${existing}.`)
  } else {
    console.log('Menunggu QR / kode pairing…')
    const credentials = await waitForPairing()
    console.log('Menunggu sesi terdaftar (registered) sebelum menutup koneksi…')
    const registered = await waitRegistered()
    if (!registered) {
      console.log('Peringatan: sesi belum terdaftar, tetap menutup setelah batas waktu.')
    }
    clearTimeout(timer)
    await finish(0, `Sesi aktif sebagai ${credentials?.meJid ?? '(jid tidak diketahui)'}.`)
  }
} catch (error) {
  clearTimeout(timer)
  if (!done) {
    console.error('pairing gagal:', error?.stack ?? error)
    await finish(1)
  }
}
