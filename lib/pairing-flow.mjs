import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import qrcode from 'qrcode-terminal'
import { waitForPairing, waitPostPairReconnect } from './pairing.mjs'

/**
 * Alur pairing WhatsApp yang dijalankan inline saat startup daemon.
 * Semua event dipasang sebelum `connect()` supaya tidak ada yang terlewat.
 */

/** Validasi nomor: 7-15 digit, kode negara ikut. Kosong = mode QR. */
export function normalizePhone(raw) {
  const digits = String(raw ?? '').replace(/[^\d]/g, '')
  if (!digits) return ''
  if (digits.length < 7 || digits.length > 15) {
    throw new Error('Nomor WhatsApp harus 7-15 digit dengan kode negara (contoh 628123456789).')
  }
  return digits
}

function abortError() {
  const error = new Error('dibatalkan')
  error.name = 'AbortError'
  return error
}

/** rl.question yang bisa dibatalkan lewat AbortSignal (untuk shutdown). */
function questionWithAbort(rl, prompt, signal) {
  if (!signal) return rl.question(prompt)
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      rl.close()
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    rl.question(prompt).then(
      (answer) => {
        signal.removeEventListener('abort', onAbort)
        resolve(answer)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

/** Tanya nomor lewat readline (TTY) atau env PAIR_PHONE; kosong = QR. */
export async function askPhone({
  input = stdin,
  output = stdout,
  envPhone = process.env.PAIR_PHONE,
  signal
} = {}) {
  const fromEnv = normalizePhone(envPhone)
  if (fromEnv) return fromEnv
  if (!input.isTTY) return ''
  const rl = createInterface({ input, output })
  try {
    for (;;) {
      const answer = await questionWithAbort(
        rl,
        'Nomor WhatsApp untuk pairing code (contoh 628123456789, kosongkan untuk scan QR): ',
        signal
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

/**
 * Jalankan pairing sampai reconnect pasca-pairing selesai.
 *
 * `auth_paired` bukan akhir: server mengirim 515, client reconnect dan login
 * sebagai registered device (`connection` open dengan `isNewLogin: true`).
 * Socket TIDAK ditutup di sini; pemanggil yang memiliki lifecycle.
 *
 * @returns {Promise<{ credentials: object | null, alreadyPaired: boolean }>}
 */
export async function pairClient({
  client,
  phone = '',
  log = console.log,
  renderQr = (qr, ttlMs) => {
    log(`\nScan QR ini (berlaku ${Math.round(ttlMs / 1000)} dtk):\n`)
    qrcode.generate(qr, { small: true })
  },
  postPairTimeoutMs = 60_000,
  isStopped = () => false
}) {
  let codeRequested = false

  const requestCode = async (reason = '') => {
    if (!phone || codeRequested) return
    codeRequested = true
    try {
      const code = await client.auth.requestPairingCode(phone)
      const formatted = code.match(/.{1,4}/g)?.join('-') ?? code
      log(`\nKode pairing: ${formatted}`)
      log('Di HP: WhatsApp -> Perangkat tertaut -> Tautkan dengan nomor telepon.\n')
      if (reason) log(`(${reason})`)
    } catch (error) {
      codeRequested = false
      log('gagal minta pairing code:', error?.message ?? error)
    }
  }

  const onQr = async ({ qr, ttlMs }) => {
    if (phone) {
      await requestCode()
      return
    }
    renderQr(qr, ttlMs)
  }
  const onPairingRequired = async ({ forceManual }) => {
    if (!phone) {
      log('Dibutuhkan input pairing. Scan QR di atas, atau jalankan ulang dengan nomor.')
      return
    }
    // Docs: forceManual berarti kode lama dibuang server; minta kode baru.
    if (forceManual) codeRequested = false
    await requestCode(forceManual ? 'server meminta kode manual baru' : '')
  }
  const onPairingCode = ({ code }) => log('Kode pairing dari server:', code)
  const onPasskeyRequired = ({ hasSigner }) => {
    if (hasSigner) {
      log('Server meminta passkey; melanjutkan handshake…')
    } else {
      log(
        'Akun ini mewajibkan passkey untuk menautkan perangkat. Pairing headless tidak bisa diselesaikan; tautkan dari perangkat yang punya passkey akunmu.'
      )
    }
  }
  const onPaired = ({ credentials }) => {
    log('\nBerhasil pairing sebagai', credentials?.meJid ?? '(jid tidak diketahui)')
  }

  client.on('auth_qr', onQr)
  client.on('auth_pairing_required', onPairingRequired)
  client.on('auth_pairing_code', onPairingCode)
  client.on('auth_passkey_required', onPasskeyRequired)
  client.on('auth_paired', onPaired)

  const paired = waitForPairing(client, { isStopped })
  paired.catch(() => {}) // di-await nanti; cegah unhandled rejection
  const postPairReconnect = waitPostPairReconnect(client, {
    startAfter: paired,
    timeoutMs: postPairTimeoutMs
  })

  try {
    await client.connect()
    const existing = client.getCredentials()?.meJid
    if (existing) {
      return { credentials: client.getCredentials(), alreadyPaired: true }
    }

    log('Menunggu QR / kode pairing…')
    const credentials = await paired
    log('Menunggu reconnect pasca-pairing (registered) sebelum menutup koneksi…')
    log('Jangan tutup terminal sampai muncul "Sesi aktif".')
    const reconnected = await postPairReconnect
    if (!reconnected) {
      throw new Error(
        `pairing belum selesai: reconnect pasca-pairing (isNewLogin) tidak terlihat dalam ${postPairTimeoutMs / 1000} dtk`
      )
    }
    return { credentials, alreadyPaired: false }
  } finally {
    client.off('auth_qr', onQr)
    client.off('auth_pairing_required', onPairingRequired)
    client.off('auth_pairing_code', onPairingCode)
    client.off('auth_passkey_required', onPasskeyRequired)
    client.off('auth_paired', onPaired)
  }
}
