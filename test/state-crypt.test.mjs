import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  readdirSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { open, seal } from '../scripts/state-crypt.mjs'

const PASS = 'test-passphrase-123'

function tempDir(prefix = 'state-crypt-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Direktori state tiruan: SQLite asli + seen.json + file WAL palsu. */
function makeStateDir() {
  const dir = tempDir('state-src-')
  const db = new DatabaseSync(join(dir, 'state.sqlite'))
  db.exec('CREATE TABLE creds (id INTEGER PRIMARY KEY, me_jid TEXT, secret BLOB)')
  db.prepare('INSERT INTO creds (me_jid, secret) VALUES (?, ?)').run(
    '628123:4@s.whatsapp.net',
    Buffer.from('SUPER-SECRET-CREDENTIAL-MARKER')
  )
  db.close()
  writeFileSync(join(dir, 'seen.json'), JSON.stringify({ ids: ['1', '2'], etag: 'W/"abc"' }))
  writeFileSync(join(dir, 'state.sqlite-wal'), 'WAL-MARKER-PLAINTEXT')
  return dir
}

test('seal/open: round-trip utuh dan ciphertext tanpa plaintext', async () => {
  const withPass = async (fn) => {
    const old = process.env.WA_STATE_PASSPHRASE
    process.env.WA_STATE_PASSPHRASE = PASS
    try {
      return await fn()
    } finally {
      if (old === undefined) delete process.env.WA_STATE_PASSPHRASE
      else process.env.WA_STATE_PASSPHRASE = old
    }
  }

  await withPass(async () => {
    const src = makeStateDir()
    const work = tempDir()
    const blob = join(work, 'state.bin')
    const dst = join(work, 'restored')

    await seal(src, blob)

    const ciphertext = readFileSync(blob)
    for (const marker of ['SUPER-SECRET-CREDENTIAL-MARKER', 'WAL-MARKER-PLAINTEXT', 'seen.json']) {
      assert.equal(ciphertext.includes(Buffer.from(marker)), false, `${marker} bocor ke ciphertext`)
    }

    await open(blob, dst)
    for (const file of readdirSync(src)) {
      assert.deepEqual(
        readFileSync(join(dst, file)),
        readFileSync(join(src, file)),
        `${file} harus identik setelah round-trip`
      )
    }

    const db = new DatabaseSync(join(dst, 'state.sqlite'), { readOnly: true })
    const row = db.prepare('SELECT me_jid FROM creds').get()
    db.close()
    assert.equal(row.me_jid, '628123:4@s.whatsapp.net')

    rmSync(src, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  })
})

test('open dengan passphrase salah gagal dan tidak membuat direktori tujuan', async () => {
  const old = process.env.WA_STATE_PASSPHRASE
  process.env.WA_STATE_PASSPHRASE = PASS
  const src = makeStateDir()
  const work = tempDir()
  const blob = join(work, 'state.bin')
  await seal(src, blob)
  process.env.WA_STATE_PASSPHRASE = 'passphrase-salah'

  const dst = join(work, 'restored')
  try {
    await assert.rejects(open(blob, dst))
    assert.equal(existsSync(dst), false, 'tujuan tidak boleh dibuat saat decrypt gagal')
  } finally {
    process.env.WA_STATE_PASSPHRASE = old
    rmSync(src, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
})

test('open menolak ciphertext yang diubah (auth tag) tanpa menyentuh state lama', async () => {
  const old = process.env.WA_STATE_PASSPHRASE
  process.env.WA_STATE_PASSPHRASE = PASS
  const src = makeStateDir()
  const work = tempDir()
  const blob = join(work, 'state.bin')
  await seal(src, blob)

  const bytes = readFileSync(blob)
  bytes[bytes.length - 20] ^= 0xff // rusak satu byte ciphertext
  writeFileSync(blob, bytes)

  const dst = join(work, 'existing')
  writeFileSync(join(work, 'marker'), 'tetap ada')
  try {
    await assert.rejects(open(blob, dst))
    assert.equal(existsSync(dst), false)
    assert.equal(existsSync(join(work, 'marker')), true)
  } finally {
    process.env.WA_STATE_PASSPHRASE = old
    rmSync(src, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
})

test('open menolak direktori tujuan yang tidak kosong tanpa --force', async () => {
  const old = process.env.WA_STATE_PASSPHRASE
  process.env.WA_STATE_PASSPHRASE = PASS
  const src = makeStateDir()
  const work = tempDir()
  const blob = join(work, 'state.bin')
  const dst = join(work, 'restored')
  await seal(src, blob)

  const { mkdirSync } = await import('node:fs')
  mkdirSync(dst)
  writeFileSync(join(dst, 'state.sqlite'), 'data lama yang valid')

  try {
    await assert.rejects(open(blob, dst), /tidak kosong/)
    assert.equal(readFileSync(join(dst, 'state.sqlite'), 'utf8'), 'data lama yang valid')
    await open(blob, dst, { force: true })
    assert.equal(existsSync(join(dst, 'seen.json')), true)
  } finally {
    process.env.WA_STATE_PASSPHRASE = old
    rmSync(src, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
})

test('seal tanpa WA_STATE_PASSPHRASE gagal jelas', async () => {
  const src = makeStateDir()
  const work = tempDir()
  const old = process.env.WA_STATE_PASSPHRASE
  delete process.env.WA_STATE_PASSPHRASE
  try {
    await assert.rejects(seal(src, join(work, 'state.bin')), /WA_STATE_PASSPHRASE/)
  } finally {
    process.env.WA_STATE_PASSPHRASE = old
    rmSync(src, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
})
