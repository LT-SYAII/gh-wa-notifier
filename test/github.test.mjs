import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GitHubApiError,
  backoffDelay,
  fetchUserEvents,
  retryDelayMs
} from '../lib/github.mjs'

const BASE = { username: 'operator', token: 'token' }

function response(status, { body = '', headers = {}, json } = {}) {
  const h = new Headers(headers)
  if (json !== undefined) {
    h.set('content-type', 'application/json')
    return new Response(JSON.stringify(json), { status, headers: h })
  }
  return new Response(body || null, { status, headers: h })
}

function recorder() {
  const sleeps = []
  return { sleeps, sleep: async (ms) => { sleeps.push(ms) } }
}

test('respons 200 mengembalikan events, etag, status, rate limit', async () => {
  const events = [{ id: '1', type: 'PushEvent' }]
  const result = await fetchUserEvents({
    ...BASE,
    fetchImpl: async () =>
      response(200, {
        json: events,
        headers: { etag: 'W/"abc"', 'x-ratelimit-remaining': '42', 'x-ratelimit-limit': '5000' }
      })
  })
  assert.deepEqual(result.events, events)
  assert.equal(result.etag, 'W/"abc"')
  assert.equal(result.status, 200)
  assert.equal(result.rateLimit.remaining, '42')
  assert.equal(result.notModified, false)
})

test('304 mengembalikan notModified dengan etag lama', async () => {
  const result = await fetchUserEvents({
    ...BASE,
    etag: 'W/"old"',
    fetchImpl: async () => response(304)
  })
  assert.equal(result.notModified, true)
  assert.equal(result.etag, 'W/"old"')
  assert.deepEqual(result.events, [])
})

test('5xx di-retry lalu berhasil', async () => {
  const { sleeps, sleep } = recorder()
  let calls = 0
  const result = await fetchUserEvents({
    ...BASE,
    sleep,
    random: () => 0,
    fetchImpl: async () => {
      calls += 1
      return calls === 1 ? response(500, { body: 'boom' }) : response(200, { json: [] })
    }
  })
  assert.equal(calls, 2)
  assert.equal(sleeps.length, 1)
  assert.equal(result.status, 200)
})

test('429 menghormati Retry-After', async () => {
  const { sleeps, sleep } = recorder()
  let calls = 0
  await fetchUserEvents({
    ...BASE,
    sleep,
    fetchImpl: async () => {
      calls += 1
      return calls === 1
        ? response(429, { headers: { 'retry-after': '2' } })
        : response(200, { json: [] })
    }
  })
  assert.deepEqual(sleeps, [2000])
})

test('403 tanpa indikasi rate limit tidak di-retry', async () => {
  const { sleeps, sleep } = recorder()
  let calls = 0
  await assert.rejects(
    fetchUserEvents({
      ...BASE,
      sleep,
      fetchImpl: async () => {
        calls += 1
        return response(403, { body: 'Forbidden: token lacks scope' })
      }
    }),
    (error) => {
      assert.ok(error instanceof GitHubApiError)
      assert.equal(error.status, 403)
      assert.equal(error.code, 'rate_limited_or_forbidden')
      return true
    }
  )
  assert.equal(calls, 1)
  assert.equal(sleeps.length, 0)
})

test('401 tidak di-retry', async () => {
  let calls = 0
  await assert.rejects(
    fetchUserEvents({
      ...BASE,
      fetchImpl: async () => {
        calls += 1
        return response(401, { body: 'bad credentials' })
      }
    }),
    GitHubApiError
  )
  assert.equal(calls, 1)
})

test('kegagalan jaringan di-retry lalu menyerah dengan network_error', async () => {
  const { sleeps, sleep } = recorder()
  let calls = 0
  await assert.rejects(
    fetchUserEvents({
      ...BASE,
      sleep,
      retry: { attempts: 2 },
      fetchImpl: async () => {
        calls += 1
        throw new Error('ECONNRESET')
      }
    }),
    (error) => {
      assert.equal(error.code, 'network_error')
      assert.equal(error.status, 0)
      return true
    }
  )
  assert.equal(calls, 2)
  assert.equal(sleeps.length, 1)
})

test('retry habis untuk 5xx lalu melempar error terakhir', async () => {
  const { sleeps, sleep } = recorder()
  let calls = 0
  await assert.rejects(
    fetchUserEvents({
      ...BASE,
      sleep,
      retry: { attempts: 3 },
      fetchImpl: async () => {
        calls += 1
        return response(503, { body: 'unavailable' })
      }
    }),
    (error) => {
      assert.equal(error.status, 503)
      return true
    }
  )
  assert.equal(calls, 3)
  assert.equal(sleeps.length, 2)
})

test('backoffDelay eksponensial dengan jitter 50-100%', () => {
  const policy = { baseMs: 1000, maxMs: 10_000 }
  assert.equal(backoffDelay(1, policy, () => 0), 500)
  assert.equal(backoffDelay(1, policy, () => 1), 1000)
  assert.equal(backoffDelay(3, policy, () => 0), 2000)
  assert.equal(backoffDelay(20, policy, () => 1), 10_000)
})

test('retryDelayMs memakai X-RateLimit-Reset saat kuota habis', () => {
  const now = 1_000_000
  const reset = now / 1000 + 5
  const delay = retryDelayMs(
    response(429, { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }),
    2,
    { baseMs: 100, maxMs: 1000, maxRetryAfterMs: 60_000 },
    { now: () => now, random: () => 0 }
  )
  assert.equal(delay, 5000)
})

test('403 rate limit (x-ratelimit-remaining 0) di-retry', async () => {
  const { sleeps, sleep } = recorder()
  let calls = 0
  const now = 1_000_000
  const result = await fetchUserEvents({
    ...BASE,
    sleep,
    now: () => now,
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) {
        return response(403, {
          body: 'API rate limit exceeded',
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 3) }
        })
      }
      return response(200, { json: [] })
    }
  })
  assert.equal(calls, 2)
  assert.deepEqual(sleeps, [3000])
  assert.equal(result.status, 200)
})

test('403 dengan Retry-After di-retry', async () => {
  const { sleeps, sleep } = recorder()
  let calls = 0
  await fetchUserEvents({
    ...BASE,
    sleep,
    fetchImpl: async () => {
      calls += 1
      return calls === 1
        ? response(403, { body: 'secondary rate limit', headers: { 'retry-after': '5' } })
        : response(200, { json: [] })
    }
  })
  assert.deepEqual(sleeps, [5000])
})

test('403 tanpa indikasi rate limit tetap permanen', async () => {
  const { sleeps, sleep } = recorder()
  await assert.rejects(
    fetchUserEvents({
      ...BASE,
      sleep,
      fetchImpl: async () => response(403, { body: 'Resource not accessible by personal access token' })
    }),
    (error) => error.status === 403
  )
  assert.equal(sleeps.length, 0)
})
