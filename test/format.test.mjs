import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeEvent, normalizeEvents, formatMessage, shortRef, collapseEvents } from '../lib/format.mjs'

const pushEvent = {
  id: '1001',
  type: 'PushEvent',
  repo: { name: 'LT-SYAII/portofolio' },
  created_at: '2026-12-15T10:00:00Z',
  payload: {
    ref: 'refs/heads/main',
    before: 'aaa111',
    after: 'bbb222',
    size: 2,
    commits: [
      { message: 'feat: halaman kontak' },
      { message: 'fix: nav rusak\n\nbody commit' }
    ]
  }
}

test('shortRef membuang prefix refs/heads dan refs/tags', () => {
  assert.equal(shortRef('refs/heads/main'), 'main')
  assert.equal(shortRef('refs/tags/v1.0.0'), 'v1.0.0')
  assert.equal(shortRef(undefined), '')
})

test('normalizeEvent PushEvent menghasilkan ringkasan + link compare', () => {
  const event = normalizeEvent(pushEvent)
  assert.equal(event.kind, 'push')
  assert.equal(event.branch, 'main')
  assert.equal(event.commitCount, 2)
  assert.equal(event.commitMessage, 'fix: nav rusak')
  assert.equal(event.url, 'https://github.com/LT-SYAII/portofolio/compare/aaa111...bbb222')
})

test('normalizeEvent menandai push tag', () => {
  const event = normalizeEvent({
    ...pushEvent,
    payload: { ...pushEvent.payload, ref: 'refs/tags/v1.0.0' }
  })
  assert.equal(event.isTag, true)
  assert.equal(event.branch, 'v1.0.0')
})

test('normalizeEvent CreateEvent hanya branch/tag', () => {
  const branch = normalizeEvent({
    id: '2',
    type: 'CreateEvent',
    repo: { name: 'a/b' },
    payload: { ref_type: 'branch', ref: 'feat/x' }
  })
  assert.equal(branch.kind, 'create')
  assert.equal(normalizeEvent({
    id: '3',
    type: 'CreateEvent',
    repo: { name: 'a/b' },
    payload: { ref_type: 'repository' }
  }), null)
})

test('normalizeEvent PullRequestEvent: merged saat closed+merged', () => {
  const merged = normalizeEvent({
    id: '4',
    type: 'PullRequestEvent',
    repo: { name: 'a/b' },
    payload: {
      action: 'closed',
      pull_request: { number: 12, title: 'Tambah login', merged: true, html_url: 'https://x' }
    }
  })
  assert.equal(merged.action, 'merged')
  assert.equal(merged.number, 12)

  const closed = normalizeEvent({
    id: '5',
    type: 'PullRequestEvent',
    repo: { name: 'a/b' },
    payload: {
      action: 'closed',
      pull_request: { number: 13, title: 'Tidak dipakai', merged: false }
    }
  })
  assert.equal(closed, null)
})

test('normalizeEvent membuang event tak menarik dan id non-string', () => {
  assert.equal(normalizeEvent({ id: '6', type: 'WatchEvent', repo: { name: 'a/b' } }), null)
  assert.equal(normalizeEvent({ id: 7, type: 'PushEvent', repo: { name: 'a/b' } }), null)
  assert.equal(normalizeEvent(null), null)
})

test('normalizeEvents mempertahankan urutan dan membuang null', () => {
  const events = normalizeEvents([pushEvent, { id: '8', type: 'WatchEvent' }])
  assert.equal(events.length, 1)
  assert.equal(events[0].id, '1001')
})

test('formatMessage menyusun header, baris, dan ringkasan sisa', () => {
  const events = Array.from({ length: 7 }, (_, i) => normalizeEvent({
    ...pushEvent,
    id: `10${i}`,
    repo: { name: `LT-SYAII/repo-${i}` }
  }))
  const text = formatMessage(events, { user: 'LT-SYAII', max: 5 })
  assert.match(text, /^\*LT-SYAII\* • \*7 aktivitas baru\*/)
  assert.match(text, /1\. \*push\* main/)
  assert.match(text, /5\./)
  assert.match(text, /… \*2\* aktivitas lain/)
  assert.doesNotMatch(text, /6\./)
})

test('formatMessage mengembalikan null untuk daftar kosong', () => {
  assert.equal(formatMessage([]), null)
  assert.equal(formatMessage(undefined), null)
})

test('push tanpa daftar commit tidak menampilkan "0 commits"', () => {
  const event = normalizeEvent({
    id: '9',
    type: 'PushEvent',
    repo: { name: 'a/b' },
    payload: { ref: 'refs/heads/main', head: 'abcdef1234567', before: '000000', commits: [] }
  })
  const text = formatMessage([event])
  assert.match(text, /\*push\* main di \*a\/b\*: abcdef1/)
  assert.doesNotMatch(text, /0 commits/)
  assert.doesNotMatch(text, /:\s*$/m)
})

test('setiap baris menyertakan link event dan memakai bold WhatsApp', () => {
  const events = normalizeEvents([
    pushEvent,
    {
      id: '5',
      type: 'PullRequestEvent',
      repo: { name: 'LT-SYAII/api' },
      payload: {
        action: 'closed',
        pull_request: { number: 3, title: 'Fix *bug*', merged: true, html_url: 'https://github.com/LT-SYAII/api/pull/3' }
      }
    }
  ])
  const lines = formatMessage(events).split('\n').filter((l) => /^\d+\./.test(l))
  assert.equal(lines.length, 2)
  for (const l of lines) assert.match(l, /↗ https:\/\/github\.com\//)
  assert.match(lines[0], /\*push\*/)
  assert.match(lines[1], /\*PR #3 merged\*/)
  // asterisk dari judul PR dinetralkan agar bold tidak rusak
  assert.match(lines[1], /Fix ∗bug∗/)
})

test('pesan tidak mengandung emoji sama sekali', () => {  const events = normalizeEvents([
    pushEvent,
    { id: '2', type: 'CreateEvent', repo: { name: 'a/b' }, payload: { ref_type: 'branch', ref: 'x' } },
    { id: '3', type: 'ReleaseEvent', repo: { name: 'a/b' }, payload: { action: 'published', release: { tag_name: 'v1' } } },
    {
      id: '4',
      type: 'PullRequestEvent',
      repo: { name: 'a/b' },
      payload: { action: 'opened', pull_request: { number: 1, title: 't' } }
    },
    { id: '5', type: 'PushEvent', repo: { name: 'a/b' }, payload: { ref: 'refs/tags/v1' } }
  ])
  const text = formatMessage(events)
  const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u
  assert.doesNotMatch(text, emoji)
  // simbol non-emoji tetap dipakai
  assert.match(text, /•/)
  assert.match(text, /↗/)
})

test('collapseEvents menggabungkan push ke repo+branch yang sama', () => {
  const make = (id) => normalizeEvent({ ...pushEvent, id })
  const collapsed = collapseEvents([make('1'), make('2'), make('3')])
  assert.equal(collapsed.length, 1)
  assert.equal(collapsed[0].commitCount, 6)
})

test('collapseEvents tidak menggabungkan event berbeda jenis/repo', () => {
  const push = normalizeEvent(pushEvent)
  const other = normalizeEvent({ ...pushEvent, id: '99', repo: { name: 'x/y' } })
  const pr = normalizeEvent({
    id: '5',
    type: 'PullRequestEvent',
    repo: { name: 'LT-SYAII/portofolio' },
    payload: { action: 'opened', pull_request: { number: 1, title: 't' } }
  })
  assert.equal(collapseEvents([push, other, pr]).length, 3)
})

test('default user tidak memakai identitas maintainer', () => {
  const header = formatMessage(normalizeEvents([pushEvent])).split('\n')[0]
  assert.match(header, /^\*operator\*/)
  assert.doesNotMatch(header, /LT-SYAII/)
})

test('teks event tidak bisa memalsukan baris atau format', () => {
  const events = normalizeEvents([
    {
      id: '9',
      type: 'PullRequestEvent',
      repo: { name: 'a/b' },
      payload: {
        action: 'opened',
        pull_request: {
          number: 1,
          title: 'judul\n1. *push* palsu',
          html_url: 'https://github.com/a/b/pull/1\nX'
        }
      }
    }
  ])
  const text = formatMessage(events)
  const eventLines = text.split('\n').filter((line) => /^\d+\./.test(line))
  assert.equal(eventLines.length, 1, 'satu event tetap satu baris')
  assert.doesNotMatch(text, /\*push\* palsu/)
  assert.match(text, /judul 1\. ∗push∗ palsu/)
  assert.doesNotMatch(text, /pull\/1\nX/)
})

test('payload rusak tidak menggagalkan normalisasi seluruh poll', () => {
  const events = normalizeEvents([
    {
      id: '1',
      type: 'PushEvent',
      repo: { name: 'a/b' },
      payload: { ref: 'refs/heads/main', commits: { bukan: 'array' } }
    },
    { id: '2', type: 'PushEvent', repo: { name: 'a/b' }, payload: { ref: 'refs/heads/main', commits: [] } }
  ])
  assert.equal(events.length, 2)
  assert.deepEqual(events.map((event) => event.id), ['1', '2'])
})
