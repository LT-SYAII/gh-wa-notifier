import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDaemon } from '../lib/daemon.mjs'

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeSession({ connectError = null } = {}) {
  return {
    connectCalls: 0,
    closeCalls: 0,
    async connect() {
      this.connectCalls += 1
      if (connectError) throw connectError
    },
    async close() {
      this.closeCalls += 1
    }
  }
}

test('start connect lalu polling berulang; stop menutup sesi', async () => {
  const session = fakeSession()
  let cycles = 0
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: {
      async runOnce() {
        cycles += 1
      }
    }
  })
  await daemon.start()
  assert.equal(session.connectCalls, 1)
  await tick(40)
  await daemon.stop()
  assert.ok(cycles >= 2, `harus polling berulang, dapat ${cycles}`)
  assert.equal(session.closeCalls, 1)
  assert.equal(daemon.running, false)
})

test('stop idempoten', async () => {
  const session = fakeSession()
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: { runOnce: async () => {} }
  })
  await daemon.start()
  await daemon.stop()
  await daemon.stop()
  assert.equal(session.closeCalls, 1)
})

test('connect gagal: start reject dan polling tidak pernah mulai', async () => {
  const session = fakeSession({ connectError: new Error('pairing diperlukan') })
  let cycles = 0
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: {
      async runOnce() {
        cycles += 1
      }
    }
  })
  await assert.rejects(daemon.start(), /pairing diperlukan/)
  await tick(20)
  assert.equal(cycles, 0)
})

test('start gagal bisa diulang setelah kondisi diperbaiki (rollback)', async () => {
  let fail = true
  const session = {
    connectCalls: 0,
    closeCalls: 0,
    async connect() {
      this.connectCalls += 1
      if (fail) throw new Error('pairing diperlukan')
    },
    async close() {
      this.closeCalls += 1
    }
  }
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: { runOnce: async () => {} }
  })
  await assert.rejects(daemon.start())
  fail = false
  await daemon.start()
  assert.equal(session.connectCalls, 2)
  assert.equal(daemon.running, true)
  await daemon.stop()
})

test('error siklus diisolasi dan polling lanjut', async () => {
  const session = fakeSession()
  const errors = []
  let cycles = 0
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: {
      async runOnce() {
        cycles += 1
        if (cycles === 1) throw new Error('fetch gagal')
      }
    },
    log: (scope, message) => errors.push(`${scope}:${message}`)
  })
  await daemon.start()
  await tick(40)
  await daemon.stop()
  assert.ok(cycles >= 2)
  assert.ok(errors.some((entry) => entry.includes('siklus gagal')))
})

test('stop saat siklus berjalan menunggu pengiriman selesai sebelum menutup sesi', async () => {
  const session = fakeSession()
  let release
  let startedResolve
  const started = new Promise((resolve) => {
    startedResolve = resolve
  })
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: {
      async runOnce() {
        startedResolve()
        await new Promise((resolve) => {
          release = resolve
        })
      }
    }
  })
  await daemon.start()
  await started

  const stopPromise = daemon.stop()
  await tick(15)
  assert.equal(session.closeCalls, 0, 'sesi tidak boleh ditutup saat pengiriman berjalan')

  release()
  await stopPromise
  assert.equal(session.closeCalls, 1)
})

function deferredSession() {
  let resolveConnect
  let rejectConnect
  return {
    connectCalls: 0,
    closeCalls: 0,
    connect() {
      this.connectCalls += 1
      return new Promise((resolve, reject) => {
        resolveConnect = resolve
        rejectConnect = reject
      })
    },
    async close() {
      this.closeCalls += 1
    },
    resolveConnect: () => resolveConnect(),
    rejectConnect: (error) => rejectConnect(error)
  }
}

test('stop saat connect berjalan: polling tidak pernah mulai, sesi ditutup sekali', async () => {
  const session = deferredSession()
  let cycles = 0
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: {
      async runOnce() {
        cycles += 1
      }
    }
  })
  const startPromise = daemon.start()
  await tick(5)
  const stopPromise = daemon.stop()
  session.resolveConnect()
  await startPromise
  await stopPromise
  await tick(20)
  assert.equal(cycles, 0, 'polling tidak boleh mulai setelah shutdown diminta')
  assert.equal(session.closeCalls, 1)
})

test('stop saat connect berjalan lalu connect reject: start tidak melempar', async () => {
  const session = deferredSession()
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: { runOnce: async () => {} }
  })
  const startPromise = daemon.start()
  await tick(5)
  const stopPromise = daemon.stop()
  session.rejectConnect(new Error('client_disconnected'))
  await startPromise
  await stopPromise
  assert.equal(session.closeCalls, 1)
})

test('start setelah stop tidak melakukan apa-apa', async () => {
  const session = fakeSession()
  const daemon = createDaemon({
    config: { pollIntervalMs: 5 },
    session,
    cycle: { runOnce: async () => {} }
  })
  await daemon.stop()
  await daemon.start()
  assert.equal(session.connectCalls, 0)
})
