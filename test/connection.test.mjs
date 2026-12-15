import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  computeReconnectDelay,
  isFatalReason,
  waitForConnection
} from '../lib/connection.mjs'

function fakeClient() {
  return new EventEmitter()
}

test('waitForConnection resolve saat event open', async () => {
  const client = fakeClient()
  const waiter = waitForConnection(client, { timeoutMs: 500 })
  client.emit('connection', { status: 'open', isNewLogin: false })
  const event = await waiter.promise
  assert.equal(event.status, 'open')
})

test('waitForConnection menolak close dengan reason dan isLogout', async () => {
  const client = fakeClient()
  const waiter = waitForConnection(client, { timeoutMs: 500 })
  client.emit('connection', { status: 'close', reason: 'failure_banned', isLogout: false })
  await assert.rejects(waiter.promise, (error) => {
    assert.match(error.message, /failure_banned/)
    assert.equal(error.reason, 'failure_banned')
    assert.equal(error.isLogout, false)
    return true
  })
})

test('waitForConnection timeout bila tidak ada event', async () => {
  const client = fakeClient()
  const waiter = waitForConnection(client, { timeoutMs: 20 })
  await assert.rejects(waiter.promise, /timeout 20ms/)
})

test('cancel melepas listener tanpa menyisakan error', () => {
  const client = fakeClient()
  const waiter = waitForConnection(client, { timeoutMs: 500 })
  waiter.cancel()
  assert.equal(client.listenerCount('connection'), 0)
  // event setelah cancel tidak boleh memicu apa pun
  client.emit('connection', { status: 'close', reason: 'client_disconnected', isLogout: false })
})

test('computeReconnectDelay: eksponensial dan berbatas', () => {
  assert.equal(computeReconnectDelay(1), 2_000)
  assert.equal(computeReconnectDelay(2), 4_000)
  assert.equal(computeReconnectDelay(3), 8_000)
  assert.equal(computeReconnectDelay(10), 30_000)
  assert.equal(computeReconnectDelay(0), 2_000)
  assert.equal(computeReconnectDelay(2, { baseMs: 100, maxMs: 250 }), 200)
})

test('isFatalReason hanya untuk alasan yang tidak bisa dipulihkan', () => {
  assert.equal(isFatalReason('stream_error_device_removed'), true)
  assert.equal(isFatalReason('failure_banned'), true)
  assert.equal(isFatalReason('stream_error_force_login'), false)
  assert.equal(isFatalReason('connection_lost'), false)
  assert.equal(isFatalReason(undefined), false)
})
