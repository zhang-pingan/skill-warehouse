import { MemoryProjectScope } from './memory-project-scope.js'
import { MAX_TOOL_RESULT_LIMIT } from './runtime-settings.js'

export const DEFAULT_EVIDENCE_CONTEXT_LIMIT = 100
export const MAX_EVIDENCE_CONTEXT_OFFSET = Number.MAX_SAFE_INTEGER - MAX_TOOL_RESULT_LIMIT - 1
const maxMessageChars = 2_000

/** Validate the optional window arguments for public evidence reads. */
export function evidenceContextOptions({ evidenceId, contextLimit, contextOffset }) {
  const limit = contextLimit === undefined ? DEFAULT_EVIDENCE_CONTEXT_LIMIT : contextLimit
  const offset = contextOffset === undefined ? 0 : contextOffset
  if ((!evidenceId && (contextLimit !== undefined || contextOffset !== undefined))
      || !Number.isSafeInteger(limit) || limit < 0 || limit > MAX_TOOL_RESULT_LIMIT
      || !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_EVIDENCE_CONTEXT_OFFSET) {
    throw Object.assign(new TypeError('contextLimit and contextOffset require an evidenceId and valid nonnegative integer values.'),
      { code: 'INVALID_MEMORY_CONTEXT', statusCode: 400 })
  }
  return evidenceId ? { limit, offset } : undefined
}

/** Read a page of readable neighboring messages by distance, then present it in source order. */
export function readEvidenceContext(db, evidence, { sessionTaskId, project, limit, offset, bodyBudget }, sourceView) {
  const empty = { surrounding: [], contextPage: { limit, offset, nextOffset: null, hasMore: false } }
  if (!limit || !evidence.session_ref_id) return empty
  const anchor = db.prepare('SELECT message_id,source_order FROM history_messages WHERE session_ref_id=? AND evidence_id=? ORDER BY source_order,message_id LIMIT 1').get(evidence.session_ref_id, evidence.evidence_id)
  if (!anchor) return empty

  const scope = project ?? new MemoryProjectScope(db)
  // Use the native order index on each side before merging by distance.
  const side = (operator, order) => `SELECT n.message_id AS id,n.source_order,${operator === '<' ? 1 : 0} AS preceding,e.evidence_id,e.source_system,e.source_external_id,e.source_uri,
      e.source_offset_json,e.occurred_at,e.ingested_at,e.author_role,e.redaction_state
    FROM history_messages n JOIN evidence e USING(evidence_id)
    WHERE n.session_ref_id=? AND (n.source_order,n.message_id) ${operator} (?,?)
      AND n.evidence_id<>? AND e.redaction_state='none' AND e.session_ref_id=n.session_ref_id
      ${sessionTaskId ? 'AND EXISTS (SELECT 1 FROM session_task_messages l WHERE l.session_task_id=? AND l.message_id=n.message_id)' : ''}
      AND ${scope.evidenceSql('e')}
    ORDER BY n.source_order ${order},n.message_id ${order} LIMIT ?`
  const sideLimit = offset + limit + 1
  const sideParameters = [evidence.session_ref_id, anchor.source_order, anchor.message_id, evidence.evidence_id,
    ...(sessionTaskId ? [sessionTaskId] : []), sideLimit]
  const rows = db.prepare(`WITH before_messages AS (${side('<', 'DESC')}), after_messages AS (${side('>', 'ASC')}),
    neighbors AS (SELECT * FROM before_messages UNION ALL SELECT * FROM after_messages)
    SELECT * FROM neighbors ORDER BY ABS(source_order-?),source_order,preceding DESC,CASE WHEN preceding THEN id END DESC,id LIMIT ? OFFSET ?`)
    .all(scope.params, ...sideParameters, ...sideParameters, anchor.source_order, limit + 1, offset)
  const readBody = db.prepare(`SELECT source_text(b.content,b.compressed,b.content_hash) AS content
    FROM evidence e JOIN source_blobs b USING(content_hash) WHERE e.evidence_id=?`)
  const selected = []
  const budget = Math.min(maxMessageChars, bodyBudget)
  let remaining = bodyBudget
  for (const row of rows.slice(0, limit)) {
    let content
    try {
      content = readBody.get(row.evidence_id)?.content ?? null
    } catch (error) {
      if (error?.code !== 'SOURCE_TEXT_UNAVAILABLE') throw error
      content = null
    }
    if (typeof content === 'string' && Math.min(content.length, budget) > remaining) break
    const truncated = typeof content === 'string' && content.length > budget
    const excerpt = truncated ? content.slice(0, budget).replace(/[\uD800-\uDBFF]$/u, '') : content ?? null
    remaining -= excerpt?.length ?? 0
    selected.push({ row, excerpt, truncated })
  }
  const hasMore = selected.length < rows.length
  selected.sort((a, b) => a.row.source_order - b.row.source_order
    || Buffer.compare(Buffer.from(a.row.id), Buffer.from(b.row.id)))
  return {
    surrounding: selected.map(({ row, excerpt, truncated }) => ({
      id: row.id, evidenceId: row.evidence_id, occurredAt: row.occurred_at, content: excerpt,
      source: sourceView({ ...row, stance: 'source', quote: null }),
      ...(truncated ? { truncated: true } : {}),
      ...(excerpt === null ? { unavailable: true } : {}),
    })),
    contextPage: { limit, offset, nextOffset: hasMore ? offset + selected.length : null, hasMore },
  }
}
