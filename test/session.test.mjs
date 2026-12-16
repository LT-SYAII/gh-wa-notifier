import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  PairingRequiredError,
  SessionFatalError,
  createWhatsAppSession
} from '../lib/session.mjs'

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

class FakeClient extends EventEmitter {
  constructor({ meJid = '628:1@s.whatsapp.net' } = {}) {
    super()
    this.meJid = meJid
    this.connectCalls = 0
    this.connectImpl = null
    this.disconnectCalls = 0
    this.sent = []
    this.newsletter = {
      send: async (jid, text) => {
        this.sent.push({ via: 'newsletter', jid, text })
        return { id: 'msg-newsletter' }
      }
    }
    this.message = {
      send: async (jid, text) => {
        this.sent.push({ via: 'message', jid, text })
        return { id: 'msg-chat' }
      }
    }
  }

  async connect() {
    this.connectCalls += 1
    if (this.connectImpl) return this.connectImpl()
    if (this.meJid) this.emit('connection', { status: 'open', isNewLogin: false })
  }

  getCredentials() {
    return this.meJid ? { meJid: this.meJid } : null
  }

  async disconnect() {
    this.disconnectCalls += 1
    this.emit('connection', { status: 'close', reason: 'client_disconnected', isLogout: false })
  }
}

const silentLogger = { info() {}, warn() {}, error() {} }

function setup({ client = new FakeClient(), store, ...options } = {}) {
  const session = createWhatsAppSession({
    client,
    store,
    logger: silentLogger,
    reconnectOptions: { baseMs: 1, maxMs: 2 },
    wait: async () => {},
    ...options
  })
  return { client, session }
}

test('connect membuka sesi bila kredensial ada', async () => {
  const { session } = setup()
  const event = await session.connect()
  assert.equal(event.status, 'open')
  assert.equal(session.state, 'open')
})

test('connect tanpa sesi melempar PairingRequiredError tanpa menggantung', async () => {
  const { session } = setup({ client: new FakeClient({ meJid: null }) })
  await assert.rejects(session.connect(), PairingRequiredError)
  assert.equal(session.state, 'idle')
})

test('close transien memicu reconnect otomatis', async () => {
  const { client, session } = setup()
  await session.connect()
  const callsAfterConnect = client.connectCalls
  client.emit('connection', { status: 'close', reason: 'connection_lost', isLogout: false })
  await tick(10)
  assert.ok(client.connectCalls > callsAfterConnect, 'client.connect dipanggil ulang')
  assert.equal(session.state, 'open')
})

test('logout memancarkan fatal dan menandai sesi tertutup', async () => {
  const { client, session } = setup()
  await session.connect()
  const fatalEvents = []
  session.on((event, payload) => {
    if (event === 'fatal') fatalEvents.push(payload)
  })
  client.emit('connection', {
    status: 'close',
    reason: 'stream_error_force_logout',
    isLogout: true
  })
  assert.equal(fatalEvents.length, 1)
  assert.equal(fatalEvents[0].isLogout, true)
  assert.equal(session.state, 'closed')
})

test('reason fatal tidak di-retry', async () => {
  const { client, session } = setup()
  await session.connect()
  const before = client.connectCalls
  client.emit('connection', { status: 'close', reason: 'failure_banned', isLogout: false })
  await tick(10)
  assert.equal(client.connectCalls, before)
  assert.equal(session.state, 'closed')
})

test('connect gagal transien lalu berhasil dengan retry', async () => {
  const client = new FakeClient()
  let attempts = 0
  client.connectImpl = async () => {
    attempts += 1
    if (attempts === 1) {
      const error = new Error('jaringan putus')
      error.reason = 'connection_lost'
      throw error
    }
    client.emit('connection', { status: 'open', isNewLogin: false })
  }
  const { session } = setup({ client })
  await session.connect()
  assert.equal(attempts, 2)
  assert.equal(session.state, 'open')
})

test('send merutekan channel ke newsletter.send dan chat ke message.send', async () => {
  const { client, session } = setup()
  await session.connect()
  const channel = await session.send('123@newsletter', 'halo channel')
  const chat = await session.send('456@s.whatsapp.net', 'halo chat')
  assert.equal(channel.id, 'msg-newsletter')
  assert.equal(chat.id, 'msg-chat')
  assert.deepEqual(
    client.sent.map((item) => item.via),
    ['newsletter', 'message']
  )
})

test('send ditolak bila belum open', async () => {
  const { session } = setup()
  await assert.rejects(session.send('123@newsletter', 'x'), /belum siap/)
})

test('close memutus koneksi dan menutup store sekali saja', async () => {
  let destroyed = 0
  const store = {
    destroy: async () => {
      destroyed += 1
    }
  }
  const { client, session } = setup({ store })
  await session.connect()
  await session.close()
  await session.close()
  assert.equal(client.disconnectCalls, 1)
  assert.equal(destroyed, 1)
})

test('connect fatal dari error close dibungkus SessionFatalError', async () => {
  const client = new FakeClient()
  client.connectImpl = async () => {
    client.emit('connection', {
      status: 'close',
      reason: 'failure_not_authorized',
      isLogout: false
    })
  }
  const { session } = setup({ client })
  await assert.rejects(session.connect(), SessionFatalError)
})

test('percobaan reconnect ter-reset setiap kali open berhasil', async () => {
  const client = new FakeClient()
  const { session } = setup({
    client,
    reconnectOptions: { baseMs: 1, maxMs: 2, maxAttempts: 2 }
  })
  await session.connect()
  const fatalEvents = []
  session.on((event, payload) => {
    if (event === 'fatal') fatalEvents.push(payload)
  })

  // Dengan maxAttempts=2: tanpa reset, siklus putus ke-3 langsung fatal.
  for (let i = 0; i < 3; i += 1) {
    const before = client.connectCalls
    client.emit('connection', { status: 'close', reason: 'connection_lost', isLogout: false })
    await tick(15)
    assert.ok(client.connectCalls > before, `siklus ${i + 1} harus reconnect`)
    assert.equal(session.state, 'open')
  }
  assert.equal(fatalEvents.length, 0)
})

test('connect yang tidak pernah resolve tetap dibatasi timeout dan dibersihkan', async () => {
  const client = new FakeClient()
  // connect menggantung selamanya, seperti socket yang diam.
  client.connect = () => new Promise(() => {})
  const { session } = setup({ client, connectTimeoutMs: 20, maxConnectAttempts: 2 })

  await assert.rejects(session.connect(), SessionFatalError)
  assert.ok(client.disconnectCalls >= 1, 'connect yang menggantung harus dibatalkan lewat disconnect')
  // Hanya listener milik session yang tersisa; listener waiter sudah dilepas.
  assert.equal(client.listenerCount('connection'), 1)
  await session.close()
  assert.equal(client.listenerCount('connection'), 0)
})

test('close saat connect pending: sesi tidak hidup kembali walau koneksi berhasil', async () => {
  const client = new FakeClient()
  let resolveConnect
  client.connect = () =>
    new Promise((resolve) => {
      resolveConnect = resolve
    })
  const { session } = setup({ client })

  const pendingConnect = session.connect()
  await tick()
  const closing = session.close()
  resolveConnect() // connect "berhasil" setelah close diminta
  client.emit('connection', { status: 'open', isNewLogin: false })

  await closing
  await assert.rejects(pendingConnect, SessionFatalError)
  assert.equal(session.state, 'closed')
  assert.equal(client.disconnectCalls, 1)
})

test('close fatal saat reconnect diteruskan ke controller, bukan ditelan', async () => {
  const client = new FakeClient()
  const { session } = setup({ client })
  await session.connect()
  const fatalEvents = []
  session.on((event, payload) => {
    if (event === 'fatal') fatalEvents.push(payload)
  })

  // Putus transien -> controller menjadwalkan reconnect; connect resolve tanpa open.
  client.connectImpl = async () => {}
  client.emit('connection', { status: 'close', reason: 'connection_lost', isLogout: false })
  await tick(15)
  assert.equal(session.state, 'connecting')

  // Server menutup dengan alasan fatal saat reconnect berjalan.
  client.emit('connection', { status: 'close', reason: 'failure_banned', isLogout: false })
  assert.equal(fatalEvents.length, 1)
  assert.match(fatalEvents[0].message, /failure_banned/)
  assert.equal(session.state, 'closed')
})
