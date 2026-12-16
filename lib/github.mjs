/**
 * Klien tipis GitHub Events API. Tidak ada dependency selain fetch bawaan.
 */

const API = 'https://api.github.com'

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

/**
 * Ambil events user (semua repo yang terlihat oleh token).
 * Mengirim If-None-Match bila etag tersedia; 304 -> notModified.
 */
export async function fetchUserEvents({
  username,
  token,
  etag,
  perPage = 100,
  fetchImpl = fetch
}) {
  if (!username) throw new Error('username wajib diisi')
  if (!token) throw new Error('token GitHub wajib diisi (GH_PAT)')

  const url = `${API}/users/${encodeURIComponent(username)}/events?per_page=${perPage}`
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'gh-wa-notifier',
    Authorization: `Bearer ${token}`
  }
  if (etag) headers['If-None-Match'] = etag

  let response
  try {
    response = await fetchImpl(url, { headers })
  } catch (cause) {
    throw new GitHubApiError({ code: 'network_error', status: 0, url, body: String(cause) })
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

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new GitHubApiError({
      code: response.status === 403 ? 'rate_limited_or_forbidden' : 'http_error',
      status: response.status,
      url,
      body: body.slice(0, 500)
    })
  }

  const events = await response.json()
  const newEtag = response.headers.get('etag') ?? undefined
  return {
    notModified: false,
    events: Array.isArray(events) ? events : [],
    etag: newEtag,
    status: response.status,
    rateLimit: readRateLimit(response)
  }
}

/** Header rate limit GitHub, untuk log operasional. */
function readRateLimit(response) {
  return {
    limit: response.headers.get('x-ratelimit-limit') ?? undefined,
    remaining: response.headers.get('x-ratelimit-remaining') ?? undefined,
    reset: response.headers.get('x-ratelimit-reset') ?? undefined
  }
}
