/**
 * Fungsi murni: ubah event GitHub menjadi ringkasan aktivitas yang menarik.
 * Tidak ada I/O di sini supaya mudah dites.
 */

const MAX_SHOWN = 5
const BRANCH_RE = /^refs\/heads\//
const TAG_RE = /^refs\/tags\//

/** Ambil short name branch dari ref penuh (`refs/heads/main` -> `main`). */
export function shortRef(ref) {
  if (!ref) return ''
  if (BRANCH_RE.test(ref)) return ref.slice('refs/heads/'.length)
  if (TAG_RE.test(ref)) return ref.slice('refs/tags/'.length)
  return ref
}

function commitSummary(payload) {
  const commits = payload?.commits ?? []
  const count = payload?.size ?? commits.length
  const head = commits.at(-1) ?? commits[0]
  const message = head?.message?.split('\n')[0]?.trim() ?? ''
  const short = message.length > 60 ? `${message.slice(0, 57)}...` : message
  return { count, message: short }
}

/**
 * Normalisasi satu event mentah dari Events API menjadi objek ringkas,
 * atau `null` bila jenisnya tidak ingin dikirim.
 */
export function normalizeEvent(raw) {
  if (!raw || typeof raw.id !== 'string' || !raw.type) return null
  const repo = raw.repo?.name ?? 'unknown/repo'
  const base = { id: raw.id, type: raw.type, repo, createdAt: raw.created_at ?? '' }

  switch (raw.type) {
    case 'PushEvent': {
      const payload = raw.payload ?? {}
      const ref = shortRef(payload.ref)
      const { count, message } = commitSummary(payload)
      const isTag = TAG_RE.test(payload.ref ?? '')
      // Events API feed hanya mengirim `head` + `before` (tanpa `after`/commits).
      const head = payload.head ?? payload.after
      const compare = head && payload.before
        ? `https://github.com/${repo}/compare/${payload.before}...${head}`
        : `https://github.com/${repo}`
      return {
        ...base,
        kind: 'push',
        branch: ref,
        isTag,
        commitCount: count,
        commitMessage: message,
        shortSha: (head ?? '').slice(0, 7),
        url: compare
      }
    }
    case 'CreateEvent': {
      const refType = raw.payload?.ref_type
      if (refType !== 'branch' && refType !== 'tag') return null
      return {
        ...base,
        kind: 'create',
        refType,
        ref: raw.payload?.ref ?? '',
        url: `https://github.com/${repo}`
      }
    }
    case 'PullRequestEvent': {
      const pr = raw.payload?.pull_request
      if (!pr) return null
      let action = raw.payload?.action
      if (action === 'closed' && pr.merged) action = 'merged'
      if (!['opened', 'merged', 'reopened'].includes(action)) return null
      return {
        ...base,
        kind: 'pull_request',
        action,
        number: pr.number,
        title: (pr.title ?? '').slice(0, 70),
        url: pr.html_url ?? `https://github.com/${repo}`
      }
    }
    case 'ReleaseEvent': {
      if (raw.payload?.action !== 'published') return null
      const release = raw.payload?.release
      if (!release) return null
      return {
        ...base,
        kind: 'release',
        tag: release.tag_name ?? '',
        name: (release.name ?? '').slice(0, 50),
        url: release.html_url ?? `https://github.com/${repo}`
      }
    }
    default:
      return null
  }
}

/** Filter daftar event mentah, pertahankan urutan terbaru dulu. */
export function normalizeEvents(rawEvents) {
  if (!Array.isArray(rawEvents)) return []
  return rawEvents.map(normalizeEvent).filter(Boolean)
}

const LINK_ARROW = '↗'

/** Bungkus teks dengan bold WhatsApp (*teks*). */
function bold(text) {
  return text ? `*${text}*` : ''
}

/**
 * Netralkan karakter format yang tidak disengaja di teks bebas
 * (mis. commit message berisi `*`). Hanya `*` yang diganti karena
 * itu penanda bold yang kita pakai sendiri.
 */
function sanitize(text) {
  return String(text ?? '').replaceAll('*', '∗')
}

function withLink(text, url) {
  return url ? `${text} ${LINK_ARROW} ${url}` : text
}

function line(event) {
  switch (event.kind) {
    case 'push': {
      if (event.isTag) return withLink(`${bold('tag')} ${event.branch} di ${bold(event.repo)}`, event.url)
      const parts = []
      if (event.commitCount > 1) parts.push(`${event.commitCount} commits`)
      else if (event.commitCount === 1) parts.push('1 commit')
      if (event.commitMessage) parts.push(`"${sanitize(event.commitMessage)}"`)
      if (parts.length === 0 && event.shortSha) parts.push(event.shortSha)
      const detail = parts.length > 0 ? `: ${parts.join(' ')}` : ''
      return withLink(`${bold('push')} ${event.branch} di ${bold(event.repo)}${detail}`, event.url)
    }
    case 'create':
      return withLink(`${bold(`${event.refType} baru`)} ${event.ref} di ${bold(event.repo)}`, event.url)
    case 'pull_request':
      return withLink(
        `${bold(`PR #${event.number} ${event.action}`)} di ${bold(event.repo)}: ${sanitize(event.title)}`,
        event.url
      )
    case 'release':
      return withLink(`${bold('release')} ${event.tag} di ${bold(event.repo)}`, event.url)
    default:
      return withLink(`• ${event.type} di ${bold(event.repo)}`, event.url)
  }
}

/**
 * Gabungkan push berulang ke repo+branch yang sama menjadi satu event
 * (jumlah commit dijumlahkan, pesan commit terbaru dipertahankan).
 */
export function collapseEvents(events) {
  const out = []
  const index = new Map()
  for (const event of events) {
    if (event.kind !== 'push') {
      out.push(event)
      continue
    }
    const key = `push:${event.repo}:${event.branch}:${event.isTag}`
    const existing = index.get(key)
    if (existing) {
      existing.commitCount += event.commitCount
      if (event.commitMessage) existing.commitMessage = event.commitMessage
      continue
    }
    const copy = { ...event }
    index.set(key, copy)
    out.push(copy)
  }
  return out
}

/**
 * Susun teks pesan WhatsApp dari daftar event ternormalisasi.
 * Push ke repo+branch yang sama digabung dulu; maksimal `max` baris.
 */
export function formatMessage(events, { user = 'operator', max = MAX_SHOWN } = {}) {
  if (!Array.isArray(events) || events.length === 0) return null
  const collapsed = collapseEvents(events)
  const shown = collapsed.slice(0, max)
  const remaining = collapsed.length - shown.length
  const header = `${bold(user)} • ${bold(`${events.length} aktivitas baru`)}`
  const body = shown.map((event, index) => `${index + 1}. ${line(event)}`).join('\n')
  const more = remaining > 0 ? `\n… ${bold(remaining)} aktivitas lain` : ''
  return `${header}\n\n${body}${more}`
}
