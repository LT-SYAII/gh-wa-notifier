/** Mask JID agar log tidak memuat nomor/JID mentah (PII). */
export function maskJid(jid) {
  if (!jid) return '?'
  const [user, server] = String(jid).split('@')
  if (!server) return `${String(jid).slice(0, 4)}…`
  if (server === 'newsletter') return `${user.slice(0, 8)}…@newsletter`
  if ((user ?? '').length <= 6) return `${user?.slice(0, 2)}…@${server}`
  return `${user.slice(0, 6)}…@${server}`
}
