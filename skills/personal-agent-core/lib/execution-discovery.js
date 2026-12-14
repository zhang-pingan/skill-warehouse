/** Bounded, backend-independent discovery of execution tasks and historical conversation work. */
import { parseJson } from './ids.js'
import { normalizeTaskLabel, searchTerms } from './fts.js'

const tokens = text => new Set(String(text ?? '').toLocaleLowerCase().match(/[\p{Script=Han}]|[\p{L}\p{N}_]+/gu) ?? [])
export function objectiveScore(left, right) {
  if (String(left).trim().toLocaleLowerCase() === String(right).trim().toLocaleLowerCase()) return 1
  const a = tokens(left), b = tokens(right)
  return a.size && b.size ? 2 * [...a].filter(item => b.has(item)).length / (a.size + b.size) : 0
}

/** Use up to two quoted labels for retrieval while retaining the whole execution objective. */
function quotedTaskNames(objective) {
  const quotes = String(objective).matchAll(/“([^“”]*)”|「([^「」]*)」|『([^『』]*)』|《([^《》]*)》|"([^"\r\n]*)"/gu)
  const names = []
  for (const quote of quotes) {
    if (names.length === 2) return undefined
    const name = quote.slice(1).find(value => value !== undefined).trim()
    if (name.length < 2 || name.length > 120 || /[“”「」『』《》"]/u.test(name) || !/[\p{L}\p{N}]/u.test(name)) return undefined
    names.push(name)
  }
  return names.length ? names : undefined
}

const taskExecutors = `WITH targets AS (
  SELECT t.*,COALESCE(
    (SELECT x.session_ref_id FROM executions e JOIN execution_sessions x USING(execution_id)
      JOIN session_refs r USING(session_ref_id) WHERE e.task_id=t.task_id AND x.role='executor'
      AND r.source_kind IS NOT 'app_server_turn' ORDER BY e.attempt_no DESC LIMIT 1),
    (SELECT session_ref_id FROM task_sessions WHERE task_id=t.task_id AND relation='executor'
      ORDER BY attached_at DESC,rowid DESC LIMIT 1)) AS executor_ref FROM tasks t)`
const eligibleLedgerSource = `(t.source_key IS NULL OR (t.source_key NOT LIKE 'dsh:%' AND t.source_key NOT LIKE 'codex-thread:%'))`

/** Text discovery requires a query when published history can participate in routing. */
export function usesExecutionSearch(service, args) {
  return service.flags.enabled('history.read') && !args.taskId && !args.explicitTaskId && !args.sessionTaskId && !args.sessionId
}

export function requireExecutionQuery(query) {
  if (typeof query !== 'string' || !searchTerms(query).length) {
    throw Object.assign(new Error('按文本查找历史任务时，请在 query 中提供至少一个可检索的词，或指定任务或会话 ID。'),
      { code: 'EXECUTION_QUERY_REQUIRED', statusCode: 400 })
  }
  return query.trim()
}

/** Identify a request that can use exact-name verification after semantic ranking. */
export function exactContinuationName(args) {
  if (args.taskId || args.explicitTaskId || args.sessionTaskId || args.sessionId || args.offset > 0
    || args.worker === 'internal' || args.intent === 'new' || args.newTask || args.forceFork
    || args.sessionAction && args.sessionAction !== 'continue'
    || args.intent !== 'continue' && args.sessionAction !== 'continue') return null
  const names = quotedTaskNames(args.objective)
  return names?.length === 1 ? names[0] : null
}

/** Check the selected historical identity and its competition in one fresh, unpaginated reader snapshot. */
export function verifyExactContinuation(service, { name, projectId = null, sourceSystem = null, target }) {
  if (!service.flags.enabled('history.read')) return false
  const db = service.database.db
  const label = normalizeTaskLabel(name)
  const scope = '($source IS NULL OR s.system=$source) AND ($project IS NULL OR p.project_id=$project)'
  const filters = { $source:sourceSystem, $project:projectId }
  const incomplete = db.prepare(`SELECT 1 FROM history_sessions h JOIN session_refs s USING(session_ref_id)
    LEFT JOIN project_locations p ON p.canonical_path=s.cwd WHERE ${scope}
    AND (h.scan_complete=0 OR h.revision<>h.published_revision OR h.last_error IS NOT NULL
      OR EXISTS (SELECT 1 FROM history_messages m WHERE m.session_ref_id=h.session_ref_id AND m.ownership IN ('unprocessed','unresolved')))
    LIMIT 1`).get(filters)
  if (incomplete) return false

  const historical = db.prepare(`SELECT h.session_task_id,h.session_ref_id,h.title,h.goal,h.state,h.context_version,l.task_id
    FROM session_tasks h JOIN session_refs s USING(session_ref_id)
    LEFT JOIN project_locations p ON p.canonical_path=s.cwd
    LEFT JOIN task_sources l ON l.source_key='history:'||h.session_task_id WHERE ${scope}`).iterate(filters)
  let matched = false
  for (const row of historical) {
    if (normalizeTaskLabel(row.title) !== label && normalizeTaskLabel(row.goal) !== label) continue
    if (row.session_task_id !== target.sessionTaskId || row.session_ref_id !== target.sessionRefId
      || row.context_version !== target.contextVersion || row.task_id !== target.taskId
      || row.state === 'cancelled') return false
    matched = true
  }
  if (!matched) return false

  const ledger = db.prepare(`${taskExecutors} SELECT t.task_id,t.objective FROM targets t
    LEFT JOIN session_refs s ON s.session_ref_id=t.executor_ref
    LEFT JOIN projects p ON p.project_id=t.project_id
    WHERE ${scope} AND t.task_state NOT IN ('cancelled','merged') AND ${eligibleLedgerSource}`).iterate(filters)
  for (const task of ledger) {
    if (task.task_id !== target.taskId && normalizeTaskLabel(task.objective) === label) return false
  }
  return true
}

/** Return source identities and page coverage; candidateRangeComplete excludes skipped earlier candidates. No native session is acquired. */
export function discoverExecutionTargets(service, args = {}) {
  const db = service.database.db
  const limit = Math.min(service.config.routeCandidateLimit, Math.max(1, args.limit ?? service.config.routeCandidateLimit))
  const offset = Math.max(0, args.offset ?? 0)
  const taskId = args.explicitTaskId ?? args.taskId ?? null
  const project = args.projectId ?? null
  const historyId = args.sessionTaskId ?? null
  const sessionId = args.sessionId ?? null
  const system = args.sourceSystem ?? null
  const query = usesExecutionSearch(service, args) ? requireExecutionQuery(args.query) : null
  const automatic = !taskId && !historyId && !sessionId && args.intent !== 'new' && args.sessionAction !== 'new'
  const quotedNames = automatic && args.objective ? quotedTaskNames(args.objective) : undefined
  const namedAlternatives = args.includeNamedAlternatives && quotedNames?.length === 2
    && normalizeTaskLabel(quotedNames[0]) !== normalizeTaskLabel(quotedNames[1]) ? quotedNames : null
  const historicalLabels = namedAlternatives ? new Map() : null
  const linkedHistory = query !== null ? `AND NOT EXISTS (
    SELECT 1 FROM task_sources link JOIN session_tasks h ON link.source_key='history:'||h.session_task_id
    JOIN history_sessions imported ON imported.session_ref_id=h.session_ref_id
    JOIN session_refs native ON native.session_ref_id=h.session_ref_id
    WHERE link.task_id=t.task_id AND (? IS NULL OR native.system=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM project_locations p WHERE p.project_id=? AND p.canonical_path=native.cwd))
  )` : ''
  const rows = db.prepare(`${taskExecutors}
    SELECT t.* FROM targets t LEFT JOIN session_refs s ON s.session_ref_id=t.executor_ref
    WHERE (t.task_state NOT IN ('cancelled','merged') OR t.task_id=?)
    AND ${eligibleLedgerSource}
    AND (? IS NULL) AND (? IS NULL OR t.task_id=?) AND (? IS NULL OR t.project_id=?)
    AND (? IS NULL OR s.external_id=?) AND (? IS NULL OR s.system=?)
    ${linkedHistory}
    ORDER BY CASE WHEN t.objective=? THEN 0 ELSE 1 END,t.updated_at DESC,t.task_id LIMIT ? OFFSET ?`)
    .all(taskId,historyId,taskId,taskId,project,project,sessionId,sessionId,system,system,...(query !== null ? [system,system,project,project] : []),args.objective ?? '',limit + 1,offset)
  const candidates = new Map()
  const sourceFor = id => db.prepare(`SELECT s.*,e.worker_policy_json,e.step_id,e.execution_id,e.execution_state
    FROM execution_sessions es JOIN executions e USING(execution_id) JOIN session_refs s USING(session_ref_id)
    WHERE e.task_id=? AND es.role='executor' AND s.source_kind IS NOT 'app_server_turn'
    ORDER BY e.attempt_no DESC LIMIT 1`).get(id)
    ?? db.prepare(`SELECT s.* FROM task_sessions ts JOIN session_refs s USING(session_ref_id)
      WHERE ts.task_id=? AND ts.relation='executor' ORDER BY ts.attached_at DESC,ts.rowid DESC LIMIT 1`).get(id)
  const attach = (candidate, source) => {
    if (!source) return candidate
    const executionCwd = db.prepare(`SELECT l.canonical_path FROM execution_sessions x
      JOIN executions e USING(execution_id) JOIN project_locations l ON l.location_id=e.workspace_location_id
      WHERE x.session_ref_id=? AND x.role='executor' ORDER BY e.rowid DESC LIMIT 1`).get(source.session_ref_id)?.canonical_path
    const cwd = executionCwd ?? source.cwd ?? (candidate.projectId ? db.prepare('SELECT canonical_path FROM project_locations WHERE project_id=? ORDER BY observed_at DESC LIMIT 1').get(candidate.projectId)?.canonical_path : null) ?? null
    return { ...candidate, sessionRefId: source.session_ref_id, sessionId: source.external_id, sourceSystem: source.system,
      sources: [...(candidate.sources ?? []).filter(item => item.type !== 'native-session'), { type: 'native-session', sessionRefId: source.session_ref_id, sessionId: source.external_id, sourceSystem: source.system }],
      ...(source.system === 'codex' ? { threadId: source.external_id } : {}), cwd, sourceKind: source.source_kind ?? null,
      nativeStatus: source.native_status ?? null, workerPolicy: parseJson(source.worker_policy_json, {}), executionId: source.execution_id ?? null,
      executionState: source.execution_state ?? null }
  }
  for (const row of rows.slice(0,limit)) {
    const score = taskId === row.task_id ? 1 : objectiveScore(args.objective,row.objective)
    const entryReason = taskId || sessionId ? 'explicit-id' : row.objective === args.objective ? 'objective-equality' : 'recent-ledger'
    const candidate = attach({ candidateId: row.task_id, taskId: row.task_id, projectId: row.project_id, objective: row.objective,
      state: row.task_state, objectiveSimilarity: score,
      sources: [{ type: 'ledger', taskId: row.task_id }],
      entry: { reason: entryReason }, isFallback: entryReason === 'recent-ledger',
      objectiveCompatible: !!taskId || score >= service.config.routeResumeThreshold }, sourceFor(row.task_id))
    candidates.set(candidate.candidateId,candidate)
  }
  const history = query !== null
    ? service.ledger.history.list({
        query, queryWeights: args.queryWeights, rawSearch: true, limit, offset, _window: limit, sourceSystem: system, projectId: project, _executionNames: quotedNames ?? [], _includeMatchedIds: true,
      })
    : null
  const ranked = history && new Map(history.records.map((record, index) => [record.id, { record, index }]))
  const historySelect = `SELECT h.*,s.system,s.external_id,s.cwd,s.source_kind,s.native_status,l.task_id,p.project_id
    FROM session_tasks h JOIN session_refs s USING(session_ref_id)
    LEFT JOIN task_sources l ON l.source_key='history:'||h.session_task_id
    LEFT JOIN project_locations p ON p.canonical_path=s.cwd`
  const historyFilter = `WHERE (? IS NULL OR h.session_task_id=?) AND (? IS NULL OR s.external_id=?) AND (? IS NULL OR s.system=?)
      AND (? IS NULL OR p.project_id=?) AND (? IS NULL OR l.task_id=?)`
  const filterParams = [historyId,historyId,sessionId,sessionId,system,system,project,project,taskId,taskId]
  const historical = history
    ? db.prepare(`${historySelect} JOIN json_each(?) rank ON h.session_task_id=rank.value
        ORDER BY CAST(rank.key AS INTEGER)`).all(JSON.stringify([...ranked.keys()]))
    : db.prepare(`${historySelect} ${historyFilter}
        ORDER BY CASE WHEN h.goal=? OR h.title=? THEN 0 ELSE 1 END,h.last_activity_at DESC,h.session_task_id LIMIT ? OFFSET ?`)
      .all(...filterParams, args.objective ?? '', args.objective ?? '', limit + 1, offset)
  if (history && historical.length < limit && !history.hasMore) {
    const remaining = limit - historical.length
    const fallbackOffset = Math.max(0, offset - history.total)
    const fallback = db.prepare(`${historySelect} JOIN history_sessions imported ON imported.session_ref_id=h.session_ref_id
      ${historyFilter} AND h.session_task_id NOT IN (SELECT value FROM json_each(?))
      ORDER BY h.last_activity_at DESC,h.session_task_id LIMIT ? OFFSET ?`)
      .all(...filterParams, JSON.stringify(history.matchedIds), remaining, fallbackOffset)
    historical.push(...fallback)
  }
  for (const row of historical.slice(0,limit)) {
    const linked = row.task_id ? service.ledger.getTask(row.task_id) : null
    const key = linked?.taskId ?? row.session_task_id
    const messages = db.prepare(`SELECT m.message_id,m.evidence_id,m.source_order FROM session_task_messages l
      JOIN history_messages m USING(message_id) WHERE l.session_task_id=? ORDER BY m.source_order DESC LIMIT 8`).all(row.session_task_id)
    const score = historyId || sessionId ? 1 : Math.max(objectiveScore(args.objective,row.goal),objectiveScore(args.objective,row.title))
    const hit = ranked?.get(row.session_task_id)?.record
    const existing = candidates.get(key)
    const candidate = attach({ ...existing, candidateId:key, taskId:linked?.taskId ?? null, sessionTaskId:row.session_task_id,
      sourceKey:`history:${row.session_task_id}`, projectId:linked?.projectId ?? row.project_id ?? null,
      title:row.title, objective:linked?.objective ?? row.goal, summary:row.summary, state:linked?.state ?? 'open', historicalState:row.state,
      contextVersion:row.context_version, messages, objectiveSimilarity:Math.max(existing?.objectiveSimilarity ?? 0,score),
      sources: [...(existing?.sources ?? []), { type: 'history', sessionTaskId: row.session_task_id }],
      entry: { reason: hit ? 'text-match' : history ? 'recent-fallback' : historyId || sessionId || taskId ? 'explicit-id' : 'recent-history' },
      ...(hit ? { isFallback: false, matchedTerms: hit.matchedTerms, missingTerms: hit.missingTerms, match: hit.match, relevance: hit.relevance, preview: hit.preview, matchedEvidence: hit.matches }
        : history ? { isFallback: true } : {}),
      objectiveCompatible:!!historyId || !!sessionId || score>=service.config.routeResumeThreshold }, linked && !historyId && !sessionId && !system ? sourceFor(linked.taskId) ?? row : row)
    candidates.set(key,candidate)
    historicalLabels?.set(key, [row.title, row.goal])
  }
  if (sessionId && !taskId && !historyId && !candidates.size) {
    const sources = db.prepare('SELECT * FROM session_refs WHERE external_id=? AND (? IS NULL OR system=?)').all(sessionId,system,system)
    for (const source of sources) {
      const linked = db.prepare('SELECT task_id FROM task_sources WHERE source_key=?').get(`session:${source.session_ref_id}`)
        ?? db.prepare("SELECT task_id FROM task_sessions WHERE session_ref_id=? AND relation='executor' ORDER BY attached_at DESC,rowid DESC LIMIT 1").get(source.session_ref_id)
      const task = linked ? service.ledger.getTask(linked.task_id) : null
      if (project && task?.projectId !== project) continue
      candidates.set(source.session_ref_id,attach({candidateId:source.session_ref_id,taskId:task?.taskId ?? null,
        sourceKey:`session:${source.session_ref_id}`,objective:task?.objective ?? args.objective,state:task?.state ?? 'open',objectiveSimilarity:1,objectiveCompatible:true,
        sources:[{type:'native-session',sessionRefId:source.session_ref_id}],entry:{reason:'explicit-id'}},source))
    }
  }
  const truncated = rows.length > limit || (history ? history.scopeTotal > offset + limit : historical.length > limit)
  const coverage = { ...service.ledger.history.coverage(), candidateLimit:limit,offset, truncated,
    candidateRangeComplete: offset === 0 && !truncated,
    supplementary:history?.supplementary ?? [], supplementaryTotal: history?.supplementaryTotal ?? 0,
    supplementaryHasMore: history?.supplementaryHasMore ?? false,
    nextOffset: truncated || history?.supplementaryHasMore ? offset + limit : null,
    lanes: { ledger: { returned:Math.min(rows.length,limit),hasMore:rows.length>limit,nextOffset:rows.length>limit?offset+limit:null },
      matches: history?.taskPage ?? null,
      fallback: history ? { total:history.scopeTotal-history.total,returned:historical.filter(row=>!ranked.has(row.session_task_id)).length,
        offset:Math.max(0,offset-history.total),hasMore:history.scopeTotal>offset+limit,nextOffset:history.scopeTotal>offset+limit?offset+limit:null } : null,
      supplementary: history?.supplementaryPage ?? null },
    historyRetrieval:history?.historyRetrieval ?? null }
  const fallbackOrder = new Map(historical.map((row, index) => [row.session_task_id, index]))
  const result = { candidates:[...candidates.values()].sort((a,b) => {
    const aRank = ranked?.get(a.sessionTaskId)?.index ?? Number.MAX_SAFE_INTEGER
    const bRank = ranked?.get(b.sessionTaskId)?.index ?? Number.MAX_SAFE_INTEGER
    return aRank - bRank || Number(b.entry.reason === 'recent-fallback') - Number(a.entry.reason === 'recent-fallback') ||
      (a.entry.reason === 'recent-fallback' && b.entry.reason === 'recent-fallback' ? fallbackOrder.get(a.sessionTaskId) - fallbackOrder.get(b.sessionTaskId) : 0) || b.objectiveSimilarity - a.objectiveSimilarity || a.candidateId.localeCompare(b.candidateId)
  }), coverage }
  if (namedAlternatives) {
    result.namedAlternatives = namedAlternatives.map(name => {
      const label = normalizeTaskLabel(name)
      const matching = result.candidates.filter(candidate =>
        [candidate.objective, ...(historicalLabels.get(candidate.candidateId) ?? [])].some(value => normalizeTaskLabel(value) === label))
      return { name, candidateIds: matching.map(candidate => candidate.candidateId) }
    })
  }
  return result
}
