import { resolve } from 'node:path'

/**
 * Konfigurasi runtime gh-wa-notifier.
 *
 * Tidak ada default yang mengarah ke maintainer: GH_PAT, GH_USER, dan
 * WA_TARGET_JID wajib diberikan operator. Ini mencegah instance baru
 * tanpa sengaja memakai identitas atau mengirim ke channel orang lain.
 */

export class ConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConfigError'
    // EX_CONFIG (sysexits.h): systemd tidak perlu restart untuk salah config.
    this.exitCode = 78
  }
}

const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000
const MIN_POLL_INTERVAL_MS = 10_000
const MAX_POLL_INTERVAL_MS = 24 * 60 * 60_000

/**
 * Baca dan validasi konfigurasi dari environment.
 * @param {Record<string, string | undefined>} env
 */
export function loadConfig(env = process.env) {
  const errors = []

  const required = (name) => {
    const value = String(env[name] ?? '').trim()
    if (!value) errors.push(`${name} wajib diisi`)
    return value
  }

  const ghPat = required('GH_PAT')
  const ghUser = required('GH_USER').replace(/^@/, '')
  const targetJid = required('WA_TARGET_JID')

  const stateDirRaw = String(env.WA_STATE_DIR ?? '').trim() || '.state'
  const stateDir = resolve(stateDirRaw)

  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
  const intervalRaw = String(env.POLL_INTERVAL_MS ?? '').trim()
  if (intervalRaw) {
    const parsed = Number(intervalRaw)
    if (!Number.isInteger(parsed) || parsed < MIN_POLL_INTERVAL_MS || parsed > MAX_POLL_INTERVAL_MS) {
      errors.push(
        `POLL_INTERVAL_MS harus bilangan bulat ${MIN_POLL_INTERVAL_MS}-${MAX_POLL_INTERVAL_MS}`
      )
    } else {
      pollIntervalMs = parsed
    }
  }

  if (ghUser && !/^[A-Za-z0-9-]+$/.test(ghUser)) {
    errors.push('GH_USER hanya boleh huruf, angka, dan tanda hubung')
  }
  if (targetJid && !/^[^@\s]+@[a-z.]+$/i.test(targetJid)) {
    errors.push('WA_TARGET_JID harus berbentuk JID WhatsApp, mis. 1234567890@s.whatsapp.net atau 1234567890@newsletter')
  }

  const logLevel = String(env.WA_LOG_LEVEL ?? 'info').trim() || 'info'
  const allowedLevels = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])
  if (!allowedLevels.has(logLevel)) {
    errors.push(`WA_LOG_LEVEL harus salah satu: ${[...allowedLevels].join(', ')}`)
  }

  if (errors.length > 0) {
    throw new ConfigError(`konfigurasi tidak valid:\n- ${errors.join('\n- ')}`)
  }

  return Object.freeze({
    ghPat,
    ghUser,
    targetJid,
    stateDir,
    pollIntervalMs,
    logLevel,
    bootstrapSend: env.BOOTSTRAP_SEND === '1',
    dryRun: env.DRY_RUN === '1'
  })
}
