import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  splitFresh,
  mergeSeen,
  parseState,
  serializeState,
  EMPTY_STATE
} from '../lib/dedupe.mjs'

const events = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 42 }, null]

test('splitFresh menyaring id yang sudah terkirim', () => {
  const fresh = splitFresh(events, ['b'])
  assert.deepEqual(fresh.map((e) => e.id), ['a', 'c'])
})

test('splitFresh tanpa seen mengembalikan semua id string', () => {
  assert.deepEqual(splitFresh(events).map((e) => e.id), ['a', 'b', 'c'])
})

test('mergeSeen membuang duplikat dan membatasi ukuran', () => {
  assert.deepEqual(mergeSeen(['x', 'y'], ['y', 'z'], 2), ['x', 'y'])
  assert.deepEqual(mergeSeen(['x', 'x'], ['x']), ['x'])
})

test('mergeSeen mengabaikan id non-string', () => {
  assert.deepEqual(mergeSeen(['a', 1, null], ['b']), ['a', 'b'])
})

test('parseState membaca JSON valid', () => {
  const state = parseState('{"ids":["a","b"],"etag":"W/\\"123\\""}')
  assert.deepEqual(state.ids, ['a', 'b'])
  assert.equal(state.etag, 'W/"123"')
})

test('parseState aman untuk file rusak/kosong', () => {
  assert.deepEqual(parseState(''), { ...EMPTY_STATE })
  assert.deepEqual(parseState('bukan json'), { ...EMPTY_STATE })
  assert.deepEqual(parseState('{"ids":[1,2]}'), { ...EMPTY_STATE })
})

test('serializeState round-trip dengan parseState', () => {
  const source = { ids: ['a'], etag: 'W/"x"' }
  assert.deepEqual(parseState(serializeState(source)), source)
  assert.deepEqual(parseState(serializeState({ ids: [] })), { ids: [], etag: undefined })
})
