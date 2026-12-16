import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ConfigError, loadConfig } from '../lib/config.mjs'

const BASE = {
  GH_PAT: 'token',
  GH_USER: 'operator',
  WA_TARGET_JID: '1234567890@newsletter'
}

test('loadConfig menerima konfigurasi minimal dan memakai default non-personal', () => {
  const config = loadConfig({ ...BASE })
  assert.equal(config.ghUser, 'operator')
  assert.equal(config.targetJid, '1234567890@newsletter')
  assert.equal(config.pollIntervalMs, 300_000)
  assert.equal(config.logLevel, 'info')
  assert.equal(config.bootstrapSend, false)
  assert.ok(config.stateDir.endsWith('.state'))
  assert.ok(Object.isFrozen(config))
  // Tidak ada identitas maintainer di default.
  assert.equal(JSON.stringify(config).includes('LT-SYAII'), false)
  assert.equal(JSON.stringify(config).includes('120363428696297330'), false)
})

test('loadConfig menolak env kosong dengan daftar field yang jelas', () => {
  assert.throws(
    () => loadConfig({}),
    (error) => {
      assert.ok(error instanceof ConfigError)
      assert.equal(error.exitCode, 78)
      assert.match(error.message, /GH_PAT wajib diisi/)
      assert.match(error.message, /GH_USER wajib diisi/)
      assert.match(error.message, /WA_TARGET_JID wajib diisi/)
      return true
    }
  )
})

test('loadConfig menolak JID, username, dan interval tidak valid', () => {
  assert.throws(() => loadConfig({ ...BASE, WA_TARGET_JID: 'bukan-jid' }), /WA_TARGET_JID/)
  assert.throws(() => loadConfig({ ...BASE, GH_USER: 'nama spasi' }), /GH_USER/)
  assert.throws(() => loadConfig({ ...BASE, POLL_INTERVAL_MS: 'abc' }), /POLL_INTERVAL_MS/)
  assert.throws(() => loadConfig({ ...BASE, POLL_INTERVAL_MS: '500' }), /POLL_INTERVAL_MS/)
  assert.throws(() => loadConfig({ ...BASE, WA_LOG_LEVEL: 'verbose' }), /WA_LOG_LEVEL/)
})

test('loadConfig menerima interval kustom dan flag boolean', () => {
  const config = loadConfig({
    ...BASE,
    POLL_INTERVAL_MS: '60000',
    BOOTSTRAP_SEND: '1',
    DRY_RUN: '1',
    WA_STATE_DIR: '/tmp/x'
  })
  assert.equal(config.pollIntervalMs, 60_000)
  assert.equal(config.bootstrapSend, true)
  assert.equal(config.dryRun, true)
  assert.equal(config.stateDir, '/tmp/x')
})
