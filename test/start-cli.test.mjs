import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { acquireStateLock } from '../lib/lock.mjs'

/**
 * Integration test entry point nyata: startup gagal (belum paired, non-TTY)
 * harus keluar dengan kode 2, melepas lock, dan menutup SQLite store.
 */
test('start.mjs: startup gagal membersihkan lock dan store', { timeout: 120_000 }, () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'start-cli-'))
  try {
    const result = spawnSync(process.execPath, ['scripts/start.mjs', '--once'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GH_PAT: 'dummy',
        GH_USER: 'operator',
        WA_TARGET_JID: '123@newsletter',
        WA_STATE_DIR: dir,
        PAIR_PHONE: ''
      },
      encoding: 'utf8',
      timeout: 90_000
    })

    assert.equal(
      result.status,
      2,
      `exit harus 2 (pairing required), dapat ${result.status}\nstdout:${result.stdout}\nstderr:${result.stderr}`
    )
    // Lock SQLite tidak menghapus file saat release; yang penting lock bisa
    // diambil lagi oleh proses berikutnya (tidak ada transaksi yang tertinggal).
    const lock = acquireStateLock(dir)
    lock.release()
    assert.equal(existsSync(join(dir, 'state.sqlite-wal')), false, 'WAL harus sudah checkpoint')
    assert.equal(existsSync(join(dir, 'state.sqlite-shm')), false, 'SHM harus ditutup')

    // Bisa dibuka ulang = tidak ada koneksi SQLite yang tertinggal.
    const db = new DatabaseSync(join(dir, 'state.sqlite'))
    db.exec('PRAGMA journal_mode')
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
