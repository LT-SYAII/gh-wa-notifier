import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Smoke test modul produksi: store SQLite (driver 'auto'), sessionId, dan
 * permukaan API yang dipakai notifier. Tidak connect ke WhatsApp.
 */
test('createWaClient: store sqlite, sessionId, newsletter.send tersedia', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wa-client-'))
  process.env.WA_STATE_DIR = dir

  try {
    const { createWaClient, createWaStore, SESSION_ID } = await import('../lib/wa-client.mjs')
    const store = createWaStore()
    const client = createWaClient({
      store,
      logger: {
        level: 'error',
        trace() {},
        debug() {},
        info() {},
        warn() {},
        error() {},
        child() {
          return this
        }
      }
    })

    assert.equal(typeof store.destroy, 'function')
    assert.equal(typeof client.newsletter?.send, 'function')
    assert.equal(typeof client.message?.send, 'function')
    assert.equal(client.getCredentials(), null)
    assert.equal(SESSION_ID, 'lt-notifier')

    await client.disconnect()
    await store.destroy()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
