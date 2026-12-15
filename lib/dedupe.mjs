/**
 * Fungsi murni untuk menyimpan id event yang sudah dikirim.
 * Format state: { ids: string[], etag?: string }.
 */

const DEFAULT_LIMIT = 1000

export const EMPTY_STATE = Object.freeze({ ids: [], etag: undefined })

/**
 * Saring event yang belum pernah dikirim (berdasarkan id).
 * Mengembalikan array event baru tanpa memutasi input.
 */
export function splitFresh(events, seenIds = []) {
  const seen = new Set(seenIds)
  const fresh = []
  for (const event of events) {
    if (!event || typeof event.id !== 'string' || seen.has(event.id)) continue
    fresh.push(event)
  }
  return fresh
}

/**
 * Gabungkan id lama + id baru, buang duplikat, dan potong ke `limit`
 * (id terbaru di depan dipertahankan).
 */
export function mergeSeen(newIds, oldIds = [], limit = DEFAULT_LIMIT) {
  const merged = []
  const seen = new Set()
  for (const id of [...newIds, ...oldIds]) {
    if (typeof id !== 'string' || seen.has(id)) continue
    seen.add(id)
    merged.push(id)
  }
  return merged.slice(0, limit)
}

/**
 * Parse isi seen.json dengan aman. File rusak/kosong -> state kosong
 * (lebih baik kirim ulang daripada crash dan melewatkan event).
 */
export function parseState(text) {
  if (!text || !text.trim()) return { ...EMPTY_STATE }
  try {
    const parsed = JSON.parse(text)
    const ids = Array.isArray(parsed?.ids)
      ? parsed.ids.filter((id) => typeof id === 'string')
      : []
    const etag = typeof parsed?.etag === 'string' ? parsed.etag : undefined
    return { ids, etag }
  } catch {
    return { ...EMPTY_STATE }
  }
}

/** Serialisasi state ke JSON yang stabil. */
export function serializeState(state) {
  const ids = Array.isArray(state?.ids) ? state.ids : []
  const out = { ids }
  if (state?.etag) out.etag = state.etag
  return JSON.stringify(out, null, 2) + '\n'
}
