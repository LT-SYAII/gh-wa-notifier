/**
 * Klien tipis GitHub Events API. Tidak ada dependency selain fetch bawaan.
 *
 * Retry berbatas: hanya 429, 5xx, dan kegagalan jaringan (transien). 401/403
 * dianggap permanen. Delay menghormati Retry-After / X-RateLimit-Reset,
 * dengan exponential backoff + jitter sebagai fallback.
 */

const API = 'https://api.github.com'

const RETRY_DEFAULTS = Object.freeze({
  attempts: 3,
  baseMs: 500,
  maxMs: 30_000,
  maxRetryAfterMs: 60_000,
  timeoutMs: 30_000
})

export class GitHubApiError extends Error {
  constructor({ code, status, url, body }) {
    super(`GitHub API ${status} ${code ?? ''} ${url ?? ''}`.trim())
    this.name = 'GitHubApiError'
    this.code = code
    this.status = status
    this.url = url
    this.body = body
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Exponential backoff dengan equal jitter (50-100% dari delay). */
export function backoffDelay(attempt, { baseMs, maxMs }, random = Math.random) {
  const raw = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1))
  return Math.round(raw * (0.5 + random() / 2))
}

/**
 * Delay sebelum retry: Retry-After (detik/HTTP-date) lebih diutamakan,
 * lalu X-RateLimit-Reset bila kuota habis, lalu backoff.
 */
export function retryDelayMs(response, attempt, policy, { random = Math.random, now = Date.now } = {}) {
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter) {
    const seconds = Number(retryAfter)
    const fromDate = Number.isNaN(seconds) ? Date.parse(retryAfter) - now() : seconds * 1000
    if (Number.isFinite(fromDate) && fromDate > 0) {
      return Math.min(policy.maxRetryAfterMs, fromDate)
    }
  }
  const remaining = response.headers.get('x-ratelimit-remaining')
  const reset = Number(response.headers.get('x-ratelimit-reset'))
  if (remaining === '0' && Number.isFinite(reset) && reset > 0) {
    const waitMs = reset * 1000 - now()
    if (waitMs > 0) return Math.min(policy.maxRetryAfterMs, waitMs)
  }
  return backoffDelay(attempt, policy, random)
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599)
}

/**
 * 403 GitHub bisa berarti rate limit (primary/secondary), bukan forbidden
 * permanen. Hanya dianggap retryable bila ada buktinya di header/body.
 */
function isRateLimited403(response, body) {
  if (response.status !== 403) return false
  if (response.headers.get('retry-after')) return true
  if (response.headers.get('x-ratelimit-remaining') === '0') return true
  return /rate limit/i.test(body)
}

/** Header rate limit GitHub, untuk log operasional. */
function readRateLimit(response) {
  return {
    limit: response.headers.get('x-ratelimit-limit') ?? undefined,
    remaining: response.headers.get('x-ratelimit-remaining') ?? undefined,
    reset: response.headers.get('x-ratelimit-reset') ?? undefined
  }
}

/**
 * Ambil events user (semua repo yang terlihat oleh token).
 * Mengirim If-None-Match bila etag tersedia; 304 -> notModified.
 */
export async function fetchUserEvents({
  username,
  token,
  etag,
  perPage = 100,
  fetchImpl = fetch,
  retry = {},
  sleep = defaultSleep,
  random = Math.random,
  now = Date.now
}) {
  if (!username) throw new Error('username wajib diisi')
  if (!token) throw new Error('token GitHub wajib diisi (GH_PAT)')

  const policy = { ...RETRY_DEFAULTS, ...retry }
  const url = `${API}/users/${encodeURIComponent(username)}/events?per_page=${perPage}`
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'gh-wa-notifier',
    Authorization: `Bearer ${token}`
  }
  if (etag) headers['If-None-Match'] = etag

  for (let attempt = 1; ; attempt += 1) {
    let response
    try {
      response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(policy.timeoutMs)
      })
    } catch (cause) {
      if (attempt >= policy.attempts) {
        throw new GitHubApiError({
          code: 'network_error',
          status: 0,
          url,
          body: String(cause?.message ?? cause)
        })
      }
      await sleep(backoffDelay(attempt, policy, random))
      continue
    }

    if (response.status === 304) {
      return {
        notModified: true,
        events: [],
        etag,
        status: 304,
        rateLimit: readRateLimit(response)
      }
    }

    if (response.ok) {
      const events = await response.json()
      return {
        notModified: false,
        events: Array.isArray(events) ? events : [],
        etag: response.headers.get('etag') ?? undefined,
        status: response.status,
        rateLimit: readRateLimit(response)
      }
    }

    const body = await response.text().catch(() => '')
    const retryable = isRetryableStatus(response.status) || isRateLimited403(response, body)
    if (retryable && attempt < policy.attempts) {
      await sleep(retryDelayMs(response, attempt, policy, { random, now }))
      continue
    }
    throw new GitHubApiError({
      code: response.status === 403 ? 'rate_limited_or_forbidden' : 'http_error',
      status: response.status,
      url,
      body: body.slice(0, 500)
    })
  }
}
