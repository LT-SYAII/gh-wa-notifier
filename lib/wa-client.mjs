import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createStore, WaClient } from 'zapo-js'
import { createSqliteStore } from '@zapo-js/store-sqlite'

export const SESSION_ID = 'lt-notifier'
export const STATE_DIR = resolve(process.env.WA_STATE_DIR ?? '.state')
export const STATE_DB = resolve(STATE_DIR, 'state.sqlite')

/**
 * Store SQLite dengan semua domain persisten yang dibutuhkan sesi.
 * messages/threads/contacts dimatikan: notifier tidak butuh arsip mailbox.
 */
export function createWaStore(path = STATE_DB) {
  mkdirSync(dirname(path), { recursive: true })
  return createStore({
    backends: {
      sqlite: createSqliteStore({ path, driver: 'auto' })
    },
    providers: {
      auth: 'sqlite',
      signal: 'sqlite',
      preKey: 'sqlite',
      session: 'sqlite',
      identity: 'sqlite',
      senderKey: 'sqlite',
      appState: 'sqlite',
      privacyToken: 'sqlite',
      messages: 'none',
      threads: 'none',
      contacts: 'none'
    }
  })
}

/**
 * WaClient untuk notifier. history dimatikan (tidak perlu sinkron mailbox)
 * dan markOnlineOnConnect dibiarkan default (false) agar bot tidak terlihat online.
 */
export function createWaClient({ store, logger } = {}) {
  return new WaClient(
    {
      store: store ?? createWaStore(),
      sessionId: SESSION_ID,
      history: { enabled: false }
    },
    logger
  )
}
