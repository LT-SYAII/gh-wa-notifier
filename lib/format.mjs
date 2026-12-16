/**
 * Fungsi murni: ubah event GitHub menjadi ringkasan aktivitas yang menarik.
 * Tidak ada I/O di sini supaya mudah dites.
 */
import { sanitizeWhatsApp } from './safe-text.mjs'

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
  const commits = Array.isArray(payload?.commits) ? payload.commits : []
  const count = Number.isFinite(payload?.size) ? payload.size : commits.length
  const head = commits.at(-1) ?? commits[0]
  const rawMessage = typeof head?.message === 'string' ? head.message : ''
  const message = rawMessage.split('\n')[0].trim()
  const short = message.length > 60 ? `${message.slice(0, 57)}...` : message
  return { count, message: short }
}

/**
 * Normalisasi satu event mentah dari Events API menjadi objek ringkas,
 * atau `null` bila jenisnya tidak ingin dikirim.
 */
export function normalizeEvent(raw) {
  if (!raw || typeof raw.id !== 'string' || !raw.type) return null
  const repo = String(raw.repo?.name ?? 'unknown/repo')
  const base = { id: raw.id, type: raw.type, repo, createdAt: String(raw.created_at ?? '') }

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
        ref: String(raw.payload?.ref ?? ''),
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
        number: Number(pr.number) || 0,
        title: String(pr.title ?? '').slice(0, 70),
        url: String(pr.html_url ?? `https://github.com/${repo}`)
      }
    }
    case 'ReleaseEvent': {
      if (raw.payload?.action !== 'published') return null
      const release = raw.payload?.release
      if (!release) return null
      return {
        ...base,
        kind: 'release',
        tag: String(release.tag_name ?? ''),
        name: String(release.name ?? '').slice(0, 50),
        url: String(release.html_url ?? `https://github.com/${repo}`)
      }
    }
    default:
      return null
  }
}

/** Filter daftar event mentah, pertahankan urutan terbaru dulu. */
export function normalizeEvents(rawEvents) {
  if (!Array.isArray(rawEvents)) return []
  // Satu event rusak tidak boleh menggagalkan seluruh poll.
  return rawEvents
    .map((raw) => {
      try {
        return normalizeEvent(raw)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

const LINK_ARROW = '↗'

/** Bungkus teks dengan bold WhatsApp (*teks*). */
function bold(text) {
  return text ? `*${text}*` : ''
}

/** URL tidak boleh membawa karakter kontrol (baris baru). */
function safeUrl(url) {
  return String(url ?? '').replace(/[\r\n\u0000-\u001f\u007f]/g, '')
}

function withLink(text, url) {
  const clean = safeUrl(url)
  return clean ? `${text} ${LINK_ARROW} ${clean}` : text
}

function line(event) {
  // Semua teks bebas disanitasi: satu event = satu baris, tanpa format liar.
  const repo = sanitizeWhatsApp(event.repo)
  switch (event.kind) {
    case 'push': {
      const branch = sanitizeWhatsApp(event.branch)
      if (event.isTag) return withLink(`${bold('tag')} ${branch} di ${bold(repo)}`, event.url)
      const parts = []
      if (event.commitCount > 1) parts.push(`${event.commitCount} commits`)
      else if (event.commitCount === 1) parts.push('1 commit')
      if (event.commitMessage) parts.push(`"${sanitizeWhatsApp(event.commitMessage)}"`)
      if (parts.length === 0 && event.shortSha) parts.push(sanitizeWhatsApp(event.shortSha))
      const detail = parts.length > 0 ? `: ${parts.join(' ')}` : ''
      return withLink(`${bold('push')} ${branch} di ${bold(repo)}${detail}`, event.url)
    }
    case 'create':
      return withLink(
        `${bold(`${event.refType} baru`)} ${sanitizeWhatsApp(event.ref)} di ${bold(repo)}`,
        event.url
      )
    case 'pull_request':
      return withLink(
        `${bold(`PR #${event.number} ${event.action}`)} di ${bold(repo)}: ${sanitizeWhatsApp(event.title)}`,
        event.url
      )
    case 'release':
      return withLink(`${bold('release')} ${sanitizeWhatsApp(event.tag)} di ${bold(repo)}`, event.url)
    default:
      return withLink(`• ${sanitizeWhatsApp(event.type)} di ${bold(repo)}`, event.url)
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
