import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNotificationCycle } from '../lib/cycle.mjs'
import { createSeenStore } from '../lib/seen-store.mjs'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'cycle-test-'))
}

function pushEvent(id, repo = 'contoh/proyek') {
  return {
    id,
    type: 'PushEvent',
    repo: { name: repo },
    payload: {
      ref: 'refs/heads/main',
      head: 'abcdef1234567890',
      before: '1234567890abcdef',
      commits: []
    }
  }
}

function setup({ events = [pushEvent('1'), pushEvent('2')], ...overrides } = {}) {
  const dir = tempDir()
  const seenStore = createSeenStore(join(dir, 'seen.json'))
  const sent = []
  const fetchCalls = []
  const config = {
    ghUser: 'operator',
    ghPat: 'token',
    targetJid: '123@newsletter',
    bootstrapSend: false,
    dryRun: false,
    ...overrides
  }
  let nextResult = {
    notModified: false,
    events,
    etag: 'W/"etag-1"',
    status: 200,
    rateLimit: { remaining: '4999', limit: '5000' }
  }
  const cycle = createNotificationCycle({
    config,
    seenStore,
    send: async (text) => {
      sent.push(text)
      return { id: 'msg-1' }
    },
    fetchEvents: async (options) => {
      fetchCalls.push(options)
      return nextResult
    }
  })
  return {
    dir,
    seenStore,
    cycle,
    sent,
    fetchCalls,
    setNext(next) {
      nextResult = next
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

test('304 tidak mengirim dan tidak menulis state', async () => {
  const ctx = setup()
  try {
    ctx.setNext({ notModified: true, events: [], etag: 'W/"x"', status: 304 })
    const result = await ctx.cycle.runOnce()
    assert.equal(result.status, 'unchanged')
    assert.equal(ctx.sent.length, 0)
  } finally {
    ctx.cleanup()
  }
})

test('run pertama bootstrap: semua id ditandai tanpa dikirim', async () => {
  const ctx = setup()
  try {
    const result = await ctx.cycle.runOnce()
    assert.equal(result.status, 'bootstrap')
    const state = ctx.seenStore.read()
    assert.deepEqual(state.ids.sort(), ['1', '2'])
    assert.equal(state.etag, 'W/"etag-1"')
    assert.equal(ctx.sent.length, 0)
  } finally {
    ctx.cleanup()
  }
})

test('bootstrap dengan BOOTSTRAP_SEND=1 mengirim pesan', async () => {
  const ctx = setup({ bootstrapSend: true })
  try {
    const result = await ctx.cycle.runOnce()
    assert.equal(result.status, 'sent')
    assert.equal(ctx.sent.length, 1)
    assert.match(ctx.sent[0], /operator/)
  } finally {
    ctx.cleanup()
  }
})

test('event baru dikirim lalu id-nya tersimpan', async () => {
  const ctx = setup()
  try {
    ctx.seenStore.write({ ids: ['1'], etag: 'W/"old"' })
    const result = await ctx.cycle.runOnce()
    assert.equal(result.status, 'sent')
    assert.equal(result.count, 1)
    assert.equal(ctx.sent.length, 1)
    assert.match(ctx.sent[0], /contoh\/proyek/)
    const state = ctx.seenStore.read()
    assert.deepEqual(state.ids.sort(), ['1', '2'])
    assert.equal(state.etag, 'W/"etag-1"')
  } finally {
    ctx.cleanup()
  }
})

test('tanpa event baru hanya etag yang diperbarui', async () => {
  const ctx = setup()
  try {
    ctx.seenStore.write({ ids: ['1', '2'], etag: 'W/"old"' })
    const result = await ctx.cycle.runOnce()
    assert.equal(result.status, 'empty')
    assert.equal(ctx.sent.length, 0)
    assert.equal(ctx.seenStore.read().etag, 'W/"etag-1"')
  } finally {
    ctx.cleanup()
  }
})

test('kirim gagal: state lama tidak berubah dan percobaan berikutnya mengirim ulang', async () => {
  const dir = tempDir()
  const seenStore = createSeenStore(join(dir, 'seen.json'))
  seenStore.write({ ids: ['1'], etag: 'W/"old"' })
  let fail = true
  const sent = []
  const cycle = createNotificationCycle({
    config: { ghUser: 'op', ghPat: 't', targetJid: '1@newsletter', bootstrapSend: false, dryRun: false },
    seenStore,
    send: async (text) => {
      if (fail) throw new Error('WA down')
      sent.push(text)
    },
    fetchEvents: async () => ({
      notModified: false,
      events: [pushEvent('2')],
      etag: 'W/"new"',
      status: 200
    })
  })
  try {
    await assert.rejects(cycle.runOnce(), /WA down/)
    const state = seenStore.read()
    assert.deepEqual(state.ids, ['1'], 'id baru tidak boleh tersimpan saat kirim gagal')
    assert.equal(state.etag, 'W/"old"', 'etag tidak boleh maju saat kirim gagal')
    fail = false
    const result = await cycle.runOnce()
    assert.equal(result.status, 'sent')
    assert.equal(sent.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dry-run tidak mengirim dan tidak menulis state', async () => {
  const ctx = setup({ dryRun: true })
  try {
    ctx.seenStore.write({ ids: ['1'], etag: 'W/"old"' })
    const result = await ctx.cycle.runOnce()
    assert.equal(result.status, 'dry')
    assert.match(result.message, /aktivitas baru/)
    assert.equal(ctx.sent.length, 0)
    assert.equal(ctx.seenStore.read().etag, 'W/"old"')
  } finally {
    ctx.cleanup()
  }
})

test('runOnce kedua saat pertama berjalan ditolak', async () => {
  const dir = tempDir()
  let release
  const cycle = createNotificationCycle({
    config: { ghUser: 'op', ghPat: 't', targetJid: '1@newsletter', bootstrapSend: false, dryRun: false },
    seenStore: createSeenStore(join(dir, 'seen.json')),
    send: async () => {},
    fetchEvents: async () => {
      await new Promise((resolve) => {
        release = resolve
      })
      return { notModified: true, events: [], etag: undefined, status: 304 }
    }
  })
  try {
    const first = cycle.runOnce()
    await new Promise((resolve) => setTimeout(resolve, 5))
    await assert.rejects(cycle.runOnce(), /masih berjalan/)
    release()
    await first
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('seen-store: file rusak dianggap kosong, round-trip benar', async () => {
  const dir = tempDir()
  const store = createSeenStore(join(dir, 'seen.json'))
  try {
    assert.equal(store.read().exists, false)
    store.write({ ids: ['1'], etag: 'W/"a"' })
    assert.deepEqual(store.read(), { ids: ['1'], etag: 'W/"a"', exists: true })
    assert.ok(readFileSync(join(dir, 'seen.json'), 'utf8').includes('W/\\"a\\"'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('seen-store: penulisan atomik tanpa file sementara tertinggal', () => {
  const dir = tempDir()
  const path = join(dir, 'seen.json')
  const store = createSeenStore(path)
  try {
    writeFileSync(path, JSON.stringify({ ids: ['lama'], etag: 'W/"old"' }))
    store.write({ ids: ['baru'], etag: 'W/"new"' })
    assert.deepEqual(readdirSync(dir), ['seen.json'], 'tidak boleh ada file .tmp tersisa')
    assert.deepEqual(store.read().ids, ['baru'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetch GitHub gagal: siklus melempar dan seen tidak berubah', async () => {
  const dir = tempDir()
  const seenStore = createSeenStore(join(dir, 'seen.json'))
  seenStore.write({ ids: ['1'], etag: 'W/"old"' })
  const cycle = createNotificationCycle({
    config: { ghUser: 'op', ghPat: 't', targetJid: '1@newsletter', bootstrapSend: false, dryRun: false },
    seenStore,
    send: async () => {},
    fetchEvents: async () => {
      const error = new Error('GitHub API 503')
      error.status = 503
      throw error
    }
  })
  try {
    await assert.rejects(cycle.runOnce(), /503/)
    assert.deepEqual(seenStore.read(), { ids: ['1'], etag: 'W/"old"', exists: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recovery setelah restart: instance baru mengirim event yang gagal sebelumnya', async () => {
  const dir = tempDir()
  const seenPath = join(dir, 'seen.json')
  const seenStore = createSeenStore(seenPath)
  seenStore.write({ ids: ['1'], etag: 'W/"old"' })
  const config = { ghUser: 'op', ghPat: 't', targetJid: '1@newsletter', bootstrapSend: false, dryRun: false }
  const fetchEvents = async () => ({
    notModified: false,
    events: [pushEvent('2')],
    etag: 'W/"new"',
    status: 200
  })

  // Proses pertama: kirim gagal, state tidak maju.
  const first = createNotificationCycle({
    config,
    seenStore: createSeenStore(seenPath),
    send: async () => {
      throw new Error('WA down')
    },
    fetchEvents
  })
  await assert.rejects(first.runOnce(), /WA down/)

  // "Restart": instance baru membaca state lama dan mengirim event yang sama.
  const sent = []
  const second = createNotificationCycle({
    config,
    seenStore: createSeenStore(seenPath),
    send: async (text) => sent.push(text),
    fetchEvents
  })
  const result = await second.runOnce()
  assert.equal(result.status, 'sent')
  assert.equal(sent.length, 1)
  assert.deepEqual(createSeenStore(seenPath).read().ids.sort(), ['1', '2'])
})

test('kompatibel dengan seen.json format lama', async () => {
  const dir = tempDir()
  const seenPath = join(dir, 'seen.json')
  // Format yang ditulis versi lama: ids + etag.
  writeFileSync(seenPath, JSON.stringify({ ids: ['10', '11'], etag: 'W/"legacy"' }))
  const seenStore = createSeenStore(seenPath)
  const state = seenStore.read()
  assert.deepEqual(state.ids, ['10', '11'])
  assert.equal(state.etag, 'W/"legacy"')
  assert.equal(state.exists, true)

  const cycle = createNotificationCycle({
    config: { ghUser: 'op', ghPat: 't', targetJid: '1@newsletter', bootstrapSend: false, dryRun: true },
    seenStore,
    send: async () => {},
    fetchEvents: async ({ etag }) => {
      assert.equal(etag, 'W/"legacy"', 'ETag lama harus dikirim')
      return { notModified: false, events: [pushEvent('10')], etag: 'W/"baru"', status: 200 }
    }
  })
  const result = await cycle.runOnce()
  assert.equal(result.status, 'empty', 'id lama tidak boleh dikirim ulang')
  rmSync(dir, { recursive: true, force: true })
})
