import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeWaServer, parsePairingQrString } from '@zapo-js/fake-server'
import { WaClient } from 'zapo-js'
import { createApp } from '../lib/app.mjs'
import { createWaStore } from '../lib/wa-client.mjs'
import { pairClient } from '../lib/pairing-flow.mjs'
import { acquireStateLock } from '../lib/lock.mjs'

const DEVICE_JID = '628123456789:1@s.whatsapp.net'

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

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function baseConfig(stateDir) {
  return {
    ghUser: 'operator',
    ghPat: 'token',
    targetJid: '6281111111111@s.whatsapp.net',
    stateDir,
    pollIntervalMs: 20,
    logLevel: 'silent',
    bootstrapSend: false,
    dryRun: false
  }
}

test(
  'lifecycle penuh: pairing inline -> connect -> polling -> shutdown',
  { timeout: 90_000 },
  async () => {
    const server = await FakeWaServer.start()
    const stateDir = mkdtempSync(join(tmpdir(), 'app-e2e-'))
    let storeDestroyed = 0

    const createStore = (path) => {
      const store = createWaStore(path)
      const original = store.destroy.bind(store)
      store.destroy = async () => {
        storeDestroyed += 1
        return original()
      }
      return store
    }

    const createClient = ({ store }) =>
      new WaClient(
        {
          store,
          sessionId: 'lt-notifier',
          chatSocketUrls: [server.url],
          testHooks: { noiseRootCa: server.noiseRootCa },
          proxy: { mediaUpload: server.mediaProxyAgent, mediaDownload: server.mediaProxyAgent }
        },
        silent
      )

    // Pairing inline lewat fake server: QR dari client dipakai server.
    async function pairViaServer({ client }) {
      const qrPromise = new Promise((resolve) => client.once('auth_qr', ({ qr }) => resolve(qr)))
      const pairing = pairClient({ client, phone: '', log: () => {}, renderQr: () => {} })
      const pipeline = await server.waitForAuthenticatedPipeline()
      const material = (async () => parsePairingQrString(await qrPromise))()
      const run = server.runPairing(pipeline, { deviceJid: DEVICE_JID }, async () => {
        const parsed = await material
        return { advSecretKey: parsed.advSecretKey, identityPublicKey: parsed.identityPublicKey }
      })
      await pairing
      await run
    }

    let cycleRuns = 0
    const app = createApp({
      config: baseConfig(stateDir),
      log: () => {},
      createStore,
      createClient,
      pair: pairViaServer,
      askPhoneImpl: async () => '',
      isTTY: () => true,
      createCycle: () => ({
        async runOnce() {
          cycleRuns += 1
          return { status: 'sent', count: 0 }
        }
      })
    })

    try {
      await app.start()
      assert.ok(app.session, 'session dibuat setelah pairing')
      assert.equal(app.session.state, 'open', 'WhatsApp terbuka setelah pairing')
      await tick(80)
      assert.ok(cycleRuns >= 1, `polling harus berjalan, dapat ${cycleRuns}`)

      const runsBeforeStop = cycleRuns
      await app.stop()
      await tick(60)
      assert.equal(cycleRuns, runsBeforeStop, 'polling berhenti setelah shutdown')
      assert.equal(storeDestroyed, 1, 'store ditutup tepat sekali')

      // Lock dilepas: proses berikutnya bisa mengambilnya.
      const lock = acquireStateLock(stateDir)
      lock.release()
    } finally {
      await app.stop().catch(() => {})
      await server.stop()
      rmSync(stateDir, { recursive: true, force: true })
    }
  }
)

test('shutdown saat pairing belum selesai membersihkan semua resource', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'app-abort-'))
  let storeDestroyed = 0
  let disconnected = 0
  let cycleCreated = 0

  const fakeClient = new EventEmitter()
  fakeClient.auth = {
    loadOrCreateCredentials: async () => {},
    requestPairingCode: async () => 'ABCD1234'
  }
  fakeClient.getState = () => ({ registered: false })
  fakeClient.getCredentials = () => null
  fakeClient.connect = async () => {}
  fakeClient.disconnect = async () => {
    disconnected += 1
    fakeClient.emit('connection', {
      status: 'close',
      reason: 'client_disconnected',
      isLogout: false
    })
  }

  const fakeStore = {
    destroy: async () => {
      storeDestroyed += 1
    }
  }

  const app = createApp({
    config: baseConfig(stateDir),
    log: () => {},
    createStore: () => fakeStore,
    createClient: async () => fakeClient,
    // Pairing yang hanya berhenti ketika client diputus.
    pair: () =>
      new Promise((resolve, reject) => {
        fakeClient.on('connection', (event) => {
          if (event.status === 'close') reject(new Error('pairing dibatalkan'))
        })
      }),
    askPhoneImpl: async () => '628123456789',
    isTTY: () => true,
    createCycle: () => {
      cycleCreated += 1
      return { runOnce: async () => {} }
    }
  })

  const starting = app.start()
  starting.catch(() => {}) // di-assert nanti
  await tick(10)

  await app.stop()
  await assert.rejects(starting, /pairing dibatalkan/)

  assert.equal(disconnected, 1, 'client diputus saat shutdown')
  assert.equal(storeDestroyed, 1, 'store ditutup saat shutdown')
  assert.equal(cycleCreated, 0, 'polling tidak pernah dimulai')

  const lock = acquireStateLock(stateDir)
  lock.release()
  rmSync(stateDir, { recursive: true, force: true })
})

function pushEvent(id) {
  return {
    id,
    type: 'PushEvent',
    repo: { name: 'operator/proyek' },
    payload: { ref: 'refs/heads/main', head: 'abcdef1234567', before: '0000000', commits: [] }
  }
}

test('wiring produksi: cycle asli memakai session.send dan menyimpan seen', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'app-wiring-'))
  const sent = []
  const fakeSession = {
    on: () => () => {},
    connect: async () => {},
    close: async () => {},
    send: async (target, text) => {
      sent.push({ target, text })
      return { id: 'msg-1' }
    }
  }
  const fakeClient = {
    auth: { loadOrCreateCredentials: async () => {} },
    getState: () => ({ registered: true }),
    getCredentials: () => ({ meJid: '628:1@s.whatsapp.net' }),
    disconnect: async () => {}
  }
  const app = createApp({
    config: { ...baseConfig(stateDir), targetJid: '123@newsletter', pollIntervalMs: 10, bootstrapSend: true },
    createStore: () => ({ destroy: async () => {} }),
    createClient: async () => fakeClient,
    createSession: () => fakeSession,
    fetchEvents: async () => ({
      notModified: false,
      events: [pushEvent('42')],
      etag: 'W/"e1"',
      status: 200
    })
  })

  try {
    await app.start()
    await tick(80)
    await app.stop()

    assert.ok(sent.length >= 1, 'cycle asli harus benar-benar mengirim lewat session.send')
    assert.equal(sent[0].target, '123@newsletter')
    assert.match(sent[0].text, /aktivitas baru/)
    assert.match(sent[0].text, /operator\/proyek/)

    const state = JSON.parse(readFileSync(join(stateDir, 'seen.json'), 'utf8'))
    assert.deepEqual(state.ids, ['42'])
    assert.equal(state.etag, 'W/"e1"')
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('shutdown saat createClient pending tidak melanjutkan startup', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'app-client-pending-'))
  let resolveClient
  let storeDestroyed = 0
  let disconnected = 0

  const app = createApp({
    config: baseConfig(stateDir),
    createStore: () => ({
      destroy: async () => {
        storeDestroyed += 1
      }
    }),
    createClient: () =>
      new Promise((resolve) => {
        resolveClient = resolve
      }),
    createSession: () => {
      throw new Error('session tidak boleh dibuat setelah shutdown')
    },
    createCycle: () => {
      throw new Error('cycle tidak boleh dibuat setelah shutdown')
    }
  })

  const starting = app.start()
  starting.catch(() => {})
  await tick(5)
  const stopping = app.stop()
  resolveClient({
    disconnect: async () => {
      disconnected += 1
    }
  })

  await starting
  await stopping
  assert.equal(storeDestroyed, 1, 'store ditutup saat shutdown')
  assert.equal(disconnected, 1, 'client yang telat dibuat tetap diputus')
})

test('shutdown saat prompt nomor menunggu input membatalkan prompt', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'app-prompt-'))
  let promptAborted = false

  const app = createApp({
    config: baseConfig(stateDir),
    createStore: () => ({ destroy: async () => {} }),
    createClient: async () => ({
      auth: { loadOrCreateCredentials: async () => {} },
      getState: () => ({ registered: false }),
      disconnect: async () => {}
    }),
    askPhoneImpl: ({ signal } = {}) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          promptAborted = true
          const error = new Error('dibatalkan')
          error.name = 'AbortError'
          reject(error)
        })
      }),
    isTTY: () => true,
    pair: async () => {}
  })

  const starting = app.start()
  starting.catch(() => {})
  await tick(5)
  await app.stop()
  await assert.rejects(starting, /dibatalkan/)
  assert.equal(promptAborted, true)

  const lock = acquireStateLock(stateDir)
  lock.release()
  rmSync(stateDir, { recursive: true, force: true })
})
