#!/usr/bin/env node
/**
 * state-crypt.mjs: bungkus/buka seluruh direktori state WhatsApp.
 *
 *   node scripts/state-crypt.mjs seal <dirState> <fileKeluaran>
 *   node scripts/state-crypt.mjs open <fileMasukan> <dirTujuan> [--force]
 *
 * Passphrase dibaca dari env WA_STATE_PASSPHRASE (tidak pernah dari argv).
 * Format file: "GHWAN1" | salt(16) | iv(12) | ciphertext | tag(16),
 * AES-256-GCM dengan key scrypt(passphrase, salt).
 *
 * `seal` mengarsipkan SELURUH direktori (sqlite, -wal, -shm, seen.json, ...)
 * sebagai tar, mencoba checkpoint WAL lebih dulu, lalu mengenkripsinya.
 * `open` menolak menimpa direktori tujuan yang tidak kosong (kecuali --force)
 * dan hanya memasang hasil ekstraksi setelah autentikasi + validasi lolos.
 */
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { appendFile, open as openFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync
} from 'node:crypto'
import { pipeline } from 'node:stream/promises'

const execFileP = promisify(execFile)

const MAGIC = Buffer.from('GHWAN1')
const SALT_LEN = 16
const IV_LEN = 12
const TAG_LEN = 16
const HEADER_LEN = MAGIC.length + SALT_LEN + IV_LEN

function passphrase() {
  const value = process.env.WA_STATE_PASSPHRASE
  if (!value) throw new Error('WA_STATE_PASSPHRASE belum diset')
  return value
}

function deriveKey(pass, salt) {
  return scryptSync(pass, salt, 32)
}

/** Checkpoint WAL bila memungkinkan; kalau gagal, WAL ikut diarsipkan apa adanya. */
async function tryCheckpoint(stateDir) {
  const dbPath = join(stateDir, 'state.sqlite')
  if (!existsSync(dbPath)) return
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      db.close()
    }
  } catch {
    // DB terkunci / runtime tanpa node:sqlite: arsip tetap konsisten karena
    // db + -wal + -shm disalin bersama dalam satu tar.
  }
}

async function seal(stateDir, outFile) {
  const pass = passphrase()
  const dir = resolve(stateDir)
  if (!existsSync(join(dir, 'state.sqlite'))) {
    throw new Error(`tidak ada state.sqlite di ${dir}`)
  }
  await tryCheckpoint(dir)

  const work = mkdtempSync(join(tmpdir(), 'state-seal-'))
  const tarPath = join(work, 'state.tar')
  try {
    await execFileP('tar', ['-C', dir, '-cf', tarPath, '.'])

    const salt = randomBytes(SALT_LEN)
    const iv = randomBytes(IV_LEN)
    const cipher = createCipheriv('aes-256-gcm', deriveKey(pass, salt), iv)

    mkdirSync(dirname(resolve(outFile)), { recursive: true, mode: 0o700 })
    const out = createWriteStream(outFile, { mode: 0o600 })
    out.write(Buffer.concat([MAGIC, salt, iv]))
    await pipeline(createReadStream(tarPath), cipher, out)
    await appendFile(outFile, cipher.getAuthTag())
    chmodSync(outFile, 0o600)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

async function open(inFile, targetDir, { force = false } = {}) {
  const pass = passphrase()
  const source = resolve(inFile)
  const target = resolve(targetDir)
  if (!existsSync(source)) throw new Error(`file terenkripsi tidak ditemukan: ${source}`)

  const size = statSync(source).size
  if (size < HEADER_LEN + TAG_LEN) throw new Error('file terenkripsi tidak valid (terlalu pendek)')

  const fd = await openFile(source, 'r')
  let header
  let tag
  try {
    header = Buffer.alloc(HEADER_LEN)
    await fd.read(header, 0, HEADER_LEN, 0)
    tag = Buffer.alloc(TAG_LEN)
    await fd.read(tag, 0, TAG_LEN, size - TAG_LEN)
  } finally {
    await fd.close()
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('file terenkripsi tidak valid (magic tidak cocok)')
  }
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_LEN)
  const iv = header.subarray(MAGIC.length + SALT_LEN, HEADER_LEN)
  const ciphertextLen = size - HEADER_LEN - TAG_LEN
  if (ciphertextLen <= 0) throw new Error('file terenkripsi tidak valid (tanpa ciphertext)')

  if (existsSync(target) && readdirSync(target).length > 0 && !force) {
    throw new Error(`direktori tujuan tidak kosong: ${target} (pakai --force untuk menimpa)`)
  }

  mkdirSync(dirname(target), { recursive: true })
  const work = mkdtempSync(join(dirname(target), '.state-open-'))
  const tarPath = join(work, 'state.tar')
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(pass, salt), iv)
    decipher.setAuthTag(tag)
    // GCM memverifikasi tag di final(); passphrase salah / file diubah -> throw.
    await pipeline(
      createReadStream(source, { start: HEADER_LEN, end: HEADER_LEN + ciphertextLen - 1 }),
      decipher,
      createWriteStream(tarPath, { mode: 0o600 })
    )

    const { stdout } = await execFileP('tar', ['-tf', tarPath])
    for (const entry of stdout.split('\n')) {
      if (!entry) continue
      const normalized = entry.replace(/^\.\//, '')
      if (normalized.startsWith('/') || normalized.split('/').includes('..')) {
        throw new Error(`arsip berisi path tidak aman: ${entry}`)
      }
    }

    const extractDir = join(work, 'extract')
    mkdirSync(extractDir, { mode: 0o700 })
    await execFileP('tar', ['-C', extractDir, '-xf', tarPath])
    if (!existsSync(join(extractDir, 'state.sqlite'))) {
      throw new Error('arsip tidak berisi state.sqlite')
    }

    rmSync(target, { recursive: true, force: true })
    mkdirSync(dirname(target), { recursive: true })
    // extractDir satu filesystem dengan target (work dibuat di parent target).
    renameSync(extractDir, target)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

async function main() {
  const [command, a, b, ...rest] = process.argv.slice(2)
  if (command === 'seal' && a && b) return seal(a, b)
  if (command === 'open' && a && b) return open(a, b, { force: rest.includes('--force') })
  throw new Error('pemakaian: state-crypt.mjs seal <dir> <file> | open <file> <dir> [--force]')
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (invokedDirectly) {
  main().catch((error) => {
    console.error('state-crypt gagal:', error?.message ?? error)
    process.exitCode = 1
  })
}

// diekspor untuk test
export { seal, open }
