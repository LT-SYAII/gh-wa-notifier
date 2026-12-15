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
import { createWaClient, hardenStateFile } from '../lib/wa-client.mjs'
import { waitForPairing, waitPostPairReconnect } from '../lib/pairing.mjs'

const PAIR_TIMEOUT_MS = 10 * 60_000
const POST_PAIR_TIMEOUT_MS = 60_000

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
    await finish(0, `Sesi aktif sebagai ${existing}.`)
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
      await finish(0, `Sesi aktif sebagai ${credentials?.meJid ?? '(jid tidak diketahui)'}.`)
    }
  }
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
