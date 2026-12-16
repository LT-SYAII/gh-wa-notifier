import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeWaServer, parsePairingQrString } from '@zapo-js/fake-server'
import { createStore, WaClient } from 'zapo-js'
import { waitForPairing, waitPostPairReconnect } from '../lib/pairing.mjs'
import { createWhatsAppSession } from '../lib/session.mjs'

const DEVICE_JID = '628123456789:1@s.whatsapp.net'
const PEER_JID = '6281111111111@s.whatsapp.net'

const silent = {
  level: 'error',
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this
  }
}

function textOf(message) {
  return (
    message?.conversation ??
    message?.extendedTextMessage?.text ??
    message?.imageMessage?.caption ??
    ''
  )
}

/**
 * Integration test protokol nyata: pairing QR + 515 + reconnect registered
 * di fake server, lalu session wrapper connect dan mengirim pesan terenkripsi
 * ke FakePeer. Tidak menyentuh WhatsApp asli.
 */
test('session connect dan kirim pesan lewat fake-server', { timeout: 60_000 }, async () => {
  const server = await FakeWaServer.start()
  const store = createStore({})
  const client = new WaClient(
    {
      store,
      sessionId: 'e2e-session',
      chatSocketUrls: [server.url],
      testHooks: { noiseRootCa: server.noiseRootCa },
      proxy: { mediaUpload: server.mediaProxyAgent, mediaDownload: server.mediaProxyAgent }
    },
    silent
  )

  try {
    // --- Fase 1: pairing QR sampai reconnect registered ---
    const qrPromise = new Promise((resolve) => client.once('auth_qr', ({ qr }) => resolve(qr)))
    const paired = waitForPairing(client)
    paired.catch(() => {})
    const postPairReconnect = waitPostPairReconnect(client, {
      startAfter: paired,
      timeoutMs: 20_000
    })

    const connectPromise = client.connect()
    const pipeline = await server.waitForAuthenticatedPipeline()
    const runPairing = server.runPairing(pipeline, { deviceJid: DEVICE_JID }, async () => {
      const material = parsePairingQrString(await qrPromise)
      return { advSecretKey: material.advSecretKey, identityPublicKey: material.identityPublicKey }
    })
    await paired
    await runPairing
    assert.equal(await postPairReconnect, true, 'reconnect pasca-pairing harus terlihat')
    await connectPromise

    // Setelah registrasi selesai, mulai koneksi bersih lewat session.
    await client.disconnect()

    const session = createWhatsAppSession({
      client,
      store,
      logger: { info() {}, warn() {}, error() {} },
      reconnectOptions: { baseMs: 5, maxMs: 20 }
    })

    const nextPipeline = server.waitForNextAuthenticatedPipeline()
    await session.connect()
    assert.equal(session.state, 'open')
    const authenticated = await nextPipeline

    // --- Fase 2: kirim pesan lewat session ke peer sungguhan ---
    const peer = await server.createFakePeer({ jid: PEER_JID }, authenticated)
    const expected = peer.expectMessage({ timeoutMs: 20_000 })
    const result = await session.send(PEER_JID, 'halo dari session')
    assert.ok(result?.id, 'send harus mengembalikan id pesan')

    const received = await expected
    assert.equal(textOf(received.message), 'halo dari session')

    await session.close()
  } finally {
    await client.disconnect().catch(() => {})
    await store.destroy().catch(() => {})
    await server.stop()
  }
})
