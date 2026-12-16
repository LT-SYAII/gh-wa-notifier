import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createReconnectController } from '../lib/reconnect.mjs'

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

function setup(options = {}) {
  const client = Object.assign(new EventEmitter(), {
    connect: async () => {},
    disconnect: async () => {}
  })
  const scheduled = []
  const fatal = []
  const controller = createReconnectController({
    client,
    baseMs: 1,
    maxMs: 2,
    openTimeoutMs: 50,
    onFatal: (error) => fatal.push(error),
    onSchedule: (info) => scheduled.push(info),
    ...options
  })
  return { client, controller, scheduled, fatal }
}

test('close non-fatal menjadwalkan reconnect dan memanggil connect', async () => {
  const { client, controller, scheduled } = setup()
  let connects = 0
  client.connect = async () => {
    connects += 1
  }
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].attempt, 1)
  await tick()
  assert.equal(connects, 1)
  controller.stop()
})

test('open me-reset percobaan', async () => {
  const { controller } = setup()
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  assert.equal(controller.attempts, 1)
  controller.handleConnection({ status: 'open', isNewLogin: false })
  assert.equal(controller.attempts, 0)
  controller.stop()
})

test('connect gagal non-fatal dijadwalkan ulang', async () => {
  const { client, controller, scheduled } = setup()
  client.connect = async () => {
    const error = new Error('socket down')
    error.reason = 'connection_lost'
    throw error
  }
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  await tick()
  assert.equal(scheduled.length, 2)
  assert.equal(scheduled[1].attempt, 2)
  controller.stop()
})

test('isLogout berhenti dan melaporkan fatal', () => {
  const { controller, fatal } = setup()
  controller.handleConnection({ status: 'close', reason: 'stream_error_force_logout', isLogout: true })
  assert.equal(fatal.length, 1)
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  assert.equal(controller.attempts, 0, 'controller berhenti setelah fatal')
})

test('alasan fatal tidak di-retry', () => {
  const { controller, fatal } = setup()
  controller.handleConnection({ status: 'close', reason: 'failure_banned', isLogout: false })
  assert.equal(fatal.length, 1)
  assert.match(fatal[0].message, /failure_banned/)
})

test('menyerah setelah maxAttempts', async () => {
  const { client, controller, fatal } = setup({ maxAttempts: 2 })
  client.connect = async () => {
    const error = new Error('socket down')
    error.reason = 'connection_lost'
    throw error
  }
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  await tick()
  await tick()
  await tick()
  assert.equal(fatal.length, 1)
  assert.match(fatal[0].message, /menyerah setelah 2 percobaan/)
})

test('stop membatalkan timer', async () => {
  const { client, controller } = setup()
  let connects = 0
  client.connect = async () => {
    connects += 1
  }
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  controller.stop()
  await tick()
  assert.equal(connects, 0)
})

test('client_disconnected tidak memicu reconnect', () => {
  const { controller, scheduled } = setup()
  controller.handleConnection({ status: 'close', reason: 'client_disconnected', isLogout: false })
  assert.equal(scheduled.length, 0)
})

test('delay reconnect memakai jitter 50-100%', () => {
  const low = setup({ baseMs: 1000, maxMs: 1000, random: () => 0 })
  low.controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  assert.equal(low.scheduled[0].delayMs, 500, '1000ms * 50%')

  const high = setup({ baseMs: 1000, maxMs: 1000, random: () => 1 })
  high.controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  assert.equal(high.scheduled[0].delayMs, 1000, '1000ms * 100%')
  low.controller.stop()
  high.controller.stop()
})

test('connect resolve tanpa event open: timeout lalu jadwalkan percobaan berikutnya', async () => {
  let nextId = 1
  const pending = new Map()
  const setTimer = (fn, ms) => {
    const id = nextId++
    pending.set(id, { fn, ms })
    return id
  }
  const clearTimer = (id) => pending.delete(id)
  const { controller, scheduled } = setup({ openTimeoutMs: 10, setTimer, clearTimer })

  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  assert.equal(scheduled.length, 1)

  // Jalankan timer retry pertama -> connect resolve -> timer open-timeout dipasang.
  const retry = [...pending.values()][0]
  pending.clear()
  await retry.fn()
  assert.equal(scheduled.length, 1)

  const openTimer = [...pending.values()][0]
  assert.ok(openTimer.ms > 0 && openTimer.ms <= 10, 'harus menunggu open dengan sisa waktu')
  pending.clear()
  openTimer.fn()
  assert.equal(scheduled.length, 2)
  assert.equal(scheduled[1].reason, 'open_timeout')
  controller.stop()
})

test('connect resolve dan open datang: tidak ada percobaan tambahan', async () => {
  const { client, controller, scheduled } = setup({ openTimeoutMs: 12 })
  client.on('connection', (event) => controller.handleConnection(event))
  client.connect = async () => {
    client.emit('connection', { status: 'open', isNewLogin: false })
  }
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(scheduled.length, 1, 'open membatalkan timer timeout')
})

test('stop membatalkan timer open timeout', async () => {
  const { controller, scheduled } = setup({ openTimeoutMs: 10 })
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  await new Promise((resolve) => setTimeout(resolve, 8))
  controller.stop()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(scheduled.length, 1)
})

test('client.connect yang tidak pernah resolve tetap di-timeout dan dijadwalkan ulang', async () => {
  const { client, controller, scheduled } = setup({ openTimeoutMs: 15 })
  client.connect = () => new Promise(() => {})
  controller.handleConnection({ status: 'close', reason: 'connection_lost', isLogout: false })
  await new Promise((resolve) => setTimeout(resolve, 90))
  assert.ok(scheduled.length >= 2, `harus ada percobaan berikutnya, dapat ${scheduled.length}`)
  assert.equal(scheduled[1].reason, 'connect_timeout')
  controller.stop()
})
