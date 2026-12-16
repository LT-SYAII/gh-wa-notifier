import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { waitForPairing, waitPostPairReconnect } from '../lib/pairing.mjs'

function fakeClient() {
  return new EventEmitter()
}

test('waitForPairing resolve kredensial saat auth_paired', async () => {
  const client = fakeClient()
  const promise = waitForPairing(client)
  client.emit('auth_paired', { credentials: { meJid: '628:1@s.whatsapp.net' } })
  const credentials = await promise
  assert.equal(credentials.meJid, '628:1@s.whatsapp.net')
})

test('waitForPairing mengabaikan close 515 lalu menunggu auth_paired', async () => {
  const client = fakeClient()
  const promise = waitForPairing(client)
  client.emit('connection', { status: 'close', reason: 'stream_error_force_login', isLogout: false })
  client.emit('auth_paired', { credentials: { meJid: 'x:1@s.whatsapp.net' } })
  assert.equal((await promise).meJid, 'x:1@s.whatsapp.net')
})

test('waitForPairing menolak close non-515 dengan metadata reason', async () => {
  const client = fakeClient()
  const promise = waitForPairing(client)
  client.emit('connection', { status: 'close', reason: 'failure_not_authorized', isLogout: false })
  await assert.rejects(promise, (error) => {
    assert.match(error.message, /failure_not_authorized/)
    assert.equal(error.reason, 'failure_not_authorized')
    assert.equal(error.isLogout, false)
    return true
  })
})

test('waitForPairing tidak melempar saat shutdown yang kita mulai sendiri', async () => {
  const client = fakeClient()
  let stopped = false
  const promise = waitForPairing(client, { isStopped: () => stopped })
  stopped = true
  client.emit('connection', { status: 'close', reason: 'client_disconnected', isLogout: false })
  client.emit('auth_paired', { credentials: { meJid: 'y:1@s.whatsapp.net' } })
  assert.equal((await promise).meJid, 'y:1@s.whatsapp.net')
})

test('waitPostPairReconnect hanya percaya open dengan isNewLogin true', async () => {
  const client = fakeClient()
  const promise = waitPostPairReconnect(client, { timeoutMs: 500 })
  client.emit('connection', { status: 'open', isNewLogin: false })
  client.emit('connection', { status: 'open', isNewLogin: true })
  assert.equal(await promise, true)
})

test('waitPostPairReconnect resolve false saat timeout', async () => {
  const client = fakeClient()
  assert.equal(await waitPostPairReconnect(client, { timeoutMs: 20 }), false)
})

test('timer waitPostPairReconnect baru aktif setelah startAfter resolve', async () => {
  const client = fakeClient()
  let release
  const startAfter = new Promise((resolve) => {
    release = resolve
  })
  let settled = false
  const promise = waitPostPairReconnect(client, { timeoutMs: 20, startAfter })
  promise.then(() => {
    settled = true
  })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(settled, false, 'timer tidak boleh jalan sebelum pairing selesai')
  release()
  assert.equal(await promise, false)
})

test('waitForPairing menolak close isLogout, bukan menggantung', async () => {
  const client = fakeClient()
  const promise = waitForPairing(client)
  client.emit('connection', {
    status: 'close',
    reason: 'stream_error_force_logout',
    isLogout: true
  })
  await assert.rejects(promise, (error) => {
    assert.equal(error.isLogout, true)
    assert.match(error.message, /logout|unlink/i)
    return true
  })
})
