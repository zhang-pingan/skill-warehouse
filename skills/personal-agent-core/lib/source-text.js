import { gunzipSync } from 'node:zlib'
import { sha256 } from './ids.js'

/** Register the shared bounded archive decoder on a read or write connection. */
export function registerSourceText(db, maxBytes) {
  db.function('source_text', { deterministic: true }, (content, compressed, hash) => {
    if (content !== null) return Buffer.from(content).toString('utf8')
    if (compressed === null) throw Object.assign(new Error('Source body is unavailable; retry after restoring the archive'), { code: 'SOURCE_TEXT_UNAVAILABLE' })
    let body
    try {
      body = gunzipSync(compressed, { maxOutputLength: maxBytes() })
    } catch (error) {
      if (!(error instanceof Error)) throw error
      throw Object.assign(new Error(error.message, { cause: error }), { code: 'SOURCE_TEXT_UNAVAILABLE' })
    }
    if (sha256(body)!==hash) throw Object.assign(new Error('Archived source hash mismatch; restore a verified backup and retry'), { code: 'SOURCE_TEXT_UNAVAILABLE' })
    return body.toString('utf8')
  })
}
