import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPoller } from '../lib/poller.mjs'

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('poller menjalankan siklus berulang sesuai interval', async () => {
  let runs = 0
  const poller = createPoller({ intervalMs: 5, run: async () => { runs += 1 } })
  poller.start()
  await tick(60)
  await poller.stop()
  assert.ok(runs >= 2, `harus berulang, dapat ${runs}`)
  assert.equal(poller.active, false)
})

test('tidak ada siklus overlap walau run lambat', async () => {
  let active = 0
  let maxActive = 0
  const poller = createPoller({
    intervalMs: 2,
    run: async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await tick(15)
      active -= 1
    }
  })
  poller.start()
  await tick(50)
  await poller.stop()
  assert.equal(maxActive, 1)
})

test('error pada run diisolasi dan dilaporkan', async () => {
  const errors = []
  let runs = 0
  const poller = createPoller({
    intervalMs: 5,
    run: async () => {
      runs += 1
      if (runs === 1) throw new Error('fetch gagal')
    },
    onError: (error) => errors.push(error)
  })
  poller.start()
  await tick(30)
  await poller.stop()
  assert.equal(errors.length, 1)
  assert.ok(runs >= 2, 'poller harus lanjut setelah error')
})

test('stop menunggu siklus yang sedang berjalan', async () => {
  let finished = false
  const poller = createPoller({
    intervalMs: 5,
    run: async () => {
      await tick(20)
      finished = true
    }
  })
  poller.start()
  await tick(2)
  await poller.stop()
  assert.equal(finished, true)
})

test('immediate=false tidak langsung menjalankan siklus', async () => {
  let runs = 0
  const poller = createPoller({ intervalMs: 200, immediate: false, run: async () => { runs += 1 } })
  poller.start()
  await tick(10)
  assert.equal(runs, 0)
  await poller.stop()
})
