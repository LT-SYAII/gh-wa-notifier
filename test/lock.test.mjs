import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LOCK_FILE, StateLockError, acquireStateLock } from '../lib/lock.mjs'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'lock-test-'))
}

test('lock kedua ditolak selama pemilik pertama hidup', () => {
  const dir = tempDir()
  try {
    const first = acquireStateLock(dir)
    assert.equal(existsSync(join(dir, LOCK_FILE)), true)
    assert.throws(() => acquireStateLock(dir), StateLockError)
    first.release()
    // Setelah dilepas, lock bisa diambil lagi.
    const second = acquireStateLock(dir)
    second.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lock otomatis tersedia lagi setelah koneksi pemilik ditutup (crash recovery)', () => {
  const dir = tempDir()
  try {
    const path = join(dir, LOCK_FILE)
    // Simulasikan proses lain yang memegang lock lalu mati: transaksi
    // eksklusif di koneksi terpisah, ditutup tanpa cleanup khusus.
    const other = new DatabaseSync(path)
    other.exec('BEGIN EXCLUSIVE')
    assert.throws(() => acquireStateLock(dir), StateLockError)
    other.close() // seperti proses mati: OS melepas lock

    const lock = acquireStateLock(dir)
    lock.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release idempoten', () => {
  const dir = tempDir()
  try {
    const lock = acquireStateLock(dir)
    lock.release()
    lock.release()
    const again = acquireStateLock(dir)
    again.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dua proses paralel: hanya satu yang berhasil', async () => {
  const dir = tempDir()
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, async () => {
        // Yield agar percobaan benar-benar berselang-seling.
        await new Promise((resolve) => setImmediate(resolve))
        return acquireStateLock(dir)
      })
    )
    const granted = results.filter((result) => result.status === 'fulfilled')
    const denied = results.filter((result) => result.status === 'rejected')
    assert.equal(granted.length, 1, 'hanya satu pemegang lock')
    assert.equal(denied.length, 5)
    for (const result of denied) assert.ok(result.reason instanceof StateLockError)
    granted[0].value.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dua proses anak: hanya satu yang memegang lock', { timeout: 180_000 }, async () => {
  const { spawn } = await import('node:child_process')
  const { writeFileSync } = await import('node:fs')
  const lockUrl = new URL('../lib/lock.mjs', import.meta.url).href
  const dir = tempDir()
  const children = []

  const holder = `
    import { acquireStateLock } from ${JSON.stringify(lockUrl)}
    import { existsSync } from 'node:fs'
    const lock = acquireStateLock(process.env.LOCK_DIR)
    console.log('LOCKED')
    while (!existsSync(process.env.LOCK_DIR + '/go')) {
      await new Promise((r) => setTimeout(r, 20))
    }
    lock.release()
    console.log('RELEASED')
  `
  const contender = `
    import { acquireStateLock } from ${JSON.stringify(lockUrl)}
    try {
      const lock = acquireStateLock(process.env.LOCK_DIR)
      console.log('LOCKED')
      lock.release()
    } catch (error) {
      console.log('DENIED:' + error.name)
    }
  `

  const run = (code, onOutput) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, LOCK_DIR: dir }
    })
    children.push(child)
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
      onOutput?.(out)
    })
    return new Promise((resolve, reject) => {
      child.on('close', (status) => resolve({ out, status }))
      child.on('error', reject)
    })
  }

  try {
    const holderDone = run(holder)
    const holderLocked = await new Promise((resolve) => {
      const child = children[0]
      let out = ''
      child.stdout.on('data', (chunk) => {
        out += chunk
        if (out.includes('LOCKED')) resolve()
      })
    })
    assert.equal(holderLocked, undefined)

    const contenderResult = await run(contender)
    assert.match(contenderResult.out, /DENIED:StateLockError/)

    writeFileSync(join(dir, 'go'), '')
    const holderResult = await holderDone
    assert.match(holderResult.out, /RELEASED/)

    // Setelah holder selesai, lock bisa dipakai lagi.
    const afterResult = await run(contender)
    assert.match(afterResult.out, /LOCKED/)
  } finally {
    for (const child of children) child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
})
