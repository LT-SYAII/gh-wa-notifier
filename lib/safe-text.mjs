/**
 * Helper teks yang aman untuk pesan WhatsApp dan log.
 *
 * Sumber teks (commit message, judul PR, nama repo, URL) berasal dari GitHub
 * dan tidak boleh bisa memecah struktur baris atau menyisipkan format.
 */

/** Buang karakter kontrol (CR/LF/NUL/...) yang bisa memalsukan baris. */
export function stripControls(text) {
  return String(text ?? '').replace(/[\r\n\u0000-\u001f\u007f]/g, ' ')
}

/** Netralkan karakter kontrol dan penanda bold WhatsApp (`*`). */
export function sanitizeWhatsApp(text) {
  return stripControls(text).replaceAll('*', '∗')
}
