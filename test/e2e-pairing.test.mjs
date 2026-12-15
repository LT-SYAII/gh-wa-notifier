import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeWaServer, parsePairingQrString } from '@zapo-js/fake-server'
import { createStore, WaClient } from 'zapo-js'
import { waitForPairing, waitPostPairReconnect } from '../lib/pairing.mjs'

/**
 * E2E pairing memakai @zapo-js/fake-server: Noise XX/IK sungguhan, pair-device,
 * pair-success, 515, lalu reconnect sebagai registered device. Tidak menyentuh
 * WhatsApp asli, jadi aman dijalankan di CI.
 *
 * Urutan penting: `runPairing` harus dipanggil sebelum menunggu QR, karena
 * server baru mengirim `pair-device` (pemicu `auth_qr`) di dalamnya. Material
 * pairing diberikan lewat resolver yang menunggu event `auth_qr` client.
 */
test('pairing QR tuntas setelah reconnect pasca-pairing (fake server)', { timeout: 30_000 }, async () => {
  const deviceJid = '628123456789:1@s.whatsapp.net'
  const server = await FakeWaServer.start()
  const client = new WaClient(
    {
      store: createStore({
        providers: { auth: 'memory', signal: 'memory', senderKey: 'memory', appState: 'memory' }
      }),
      sessionId: 'e2e-pair',
      chatSocketUrls: [server.url],
      testHooks: { noiseRootCa: server.noiseRootCa },
      proxy: { mediaUpload: server.mediaProxyAgent, mediaDownload: server.mediaProxyAgent }
    },
    {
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
  )

  try {
    const qrPromise = new Promise((resolve) => client.once('auth_qr', ({ qr }) => resolve(qr)))
    const paired = waitForPairing(client)
    paired.catch(() => {}) // di-await nanti, jangan jadi unhandled rejection
    const postPairReconnect = waitPostPairReconnect(client, {
      startAfter: paired,
      timeoutMs: 20_000
    })

    const connectPromise = client.connect()
    const pipeline = await server.waitForAuthenticatedPipeline()

    // Resolver material menunggu auth_qr; jangan await runPairing sebelum QR.
    const runPairing = server.runPairing(pipeline, { deviceJid }, async () => {
      const qr = await qrPromise
      const material = parsePairingQrString(qr)
      return { advSecretKey: material.advSecretKey, identityPublicKey: material.identityPublicKey }
    })

    const credentials = await paired
    assert.equal(credentials.meJid, deviceJid)
    await runPairing
    assert.equal(
      await postPairReconnect,
      true,
      'harus melihat connection open dengan isNewLogin setelah 515'
    )
    await connectPromise

    await client.disconnect()
    assert.equal(
      client.getCredentials()?.meJid,
      deviceJid,
      'kredensial tetap ada setelah disconnect'
    )
  } finally {
    await client.disconnect().catch(() => {})
    await server.stop()
  }
})
