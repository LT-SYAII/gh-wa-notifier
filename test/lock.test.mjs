import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCK_FILE, StateLockError, acquireStateLock } from '../lib/lock.mjs'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'lock-test-'))
}

test('lock kedua ditolak selama pemilik pertama hidup', () => {
  const dir = tempDir()
  try {
    const first = acquireStateLock(dir, { pid: 111 })
    assert.equal(existsSync(join(dir, LOCK_FILE)), true)
    assert.throws(
      () => acquireStateLock(dir, { pid: 222, isAlive: (pid) => pid === 111 }),
      StateLockError
    )
    first.release()
    assert.equal(existsSync(join(dir, LOCK_FILE)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lock basi dari proses mati dibersihkan otomatis', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: 999, startedAt: 'x' }))
    const lock = acquireStateLock(dir, { pid: 123, isAlive: () => false })
    assert.equal(JSON.parse(readFileSync(join(dir, LOCK_FILE), 'utf8')).pid, 123)
    lock.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release tidak menghapus lock milik proses lain', () => {
  const dir = tempDir()
  try {
    const lock = acquireStateLock(dir, { pid: 123 })
    // Simulasikan lock diambil alih proses lain setelah release pertama.
    writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: 777 }))
    lock.release()
    assert.equal(JSON.parse(readFileSync(join(dir, LOCK_FILE), 'utf8')).pid, 777)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release idempoten dan lock rusak dianggap basi', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, LOCK_FILE), 'bukan json')
    const lock = acquireStateLock(dir, { pid: 123 })
    lock.release()
    lock.release()
    assert.equal(existsSync(join(dir, LOCK_FILE)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
