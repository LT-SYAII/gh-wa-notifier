#!/usr/bin/env node
/** Syntax check semua modul .mjs di scripts/ dan lib/. */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const root = new URL('..', import.meta.url).pathname
const files = []
for (const dir of ['scripts', 'lib']) {
  for (const name of readdirSync(join(root, dir)).sort()) {
    if (name.endsWith('.mjs')) files.push(join(dir, name))
  }
}
for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' })
}
console.log(`syntax OK: ${files.length} file`)
