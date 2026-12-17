/** Bounded, backend-independent discovery of execution tasks and historical conversation work. */
import { MemoryProjectScope, taskSourceSystem, taskExecutorRef, executionBindingMatches, historyBindingKey } from './memory-project-scope.js'
import { executionTargetConflict, observeExecutionTarget } from './execution-scope.js'
import { parseJson } from './ids.js'
import { executionTaskPage } from './ledger-search.js'
import { compileHistorySearch, normalizeTaskLabel, searchTerms } from './fts.js'

const tokens = text => new Set(String(text ?? '').toLocaleLowerCase().match(/[\p{Script=Han}]|[\p{L}\p{N}_]+/gu) ?? [])
export function objectiveScore(left, right) {
  if (String(left).trim().toLocaleLowerCase() === String(right).trim().toLocaleLowerCase()) return 1
  const a = tokens(left), b = tokens(right)
  return a.size && b.size ? 2 * [...a].filter(item => b.has(item)).length / (a.size + b.size) : 0
}

/** Every quoted label can identify an existing candidate. Retrieval and exact continuation require an unambiguous list. */
function quotedTaskNames(objective) {
  const quotes = String(objective).matchAll(/“([^“”]*)”|「([^「」]*)」|『([^『』]*)』|《([^《》]*)》|"([^"\r\n]*)"/gu)
  const labels = new Set()
  const names = []
  let eligible = true
  for (const quote of quotes) {
    const name = quote.slice(1).find(value => value !== undefined).trim()
    const label = normalizeTaskLabel(name)
    if (label) labels.add(label)
    if (names.length >= 2 || name.length < 2 || name.length > 120 || /[“”「」『』《》"]/u.test(name) || !/[\p{L}\p{N}]/u.test(name)) eligible = false
    else names.push(name)
  }
  return { labels, retrieval: eligible && names.length ? names : undefined }
}

const taskExecutors = `WITH targets AS (SELECT t.*,${taskExecutorRef('t')} AS executor_ref,${taskSourceSystem('t')} AS executor_system FROM tasks t)`
const validLedgerBinding = executionBindingMatches('t','t.executor_ref')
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
  const names = quotedTaskNames(args.objective).retrieval
  return names?.length === 1 ? names[0] : null
}

/** Check the selected historical identity and its competition in one fresh, unpaginated reader snapshot. */
export function verifyExactContinuation(service, { name, projectId = null, sourceSystem = null, target }) {
  if (!service.flags.enabled('history.read')) return false
  const db = service.database.db
  const range = new MemoryProjectScope(db, projectId, sourceSystem)
  if (executionTargetConflict(service, {projectId,sourceSystem}, {...target,sourceSystem,sourceKey:`history:${target.sessionTaskId}`})) return false
  const label = normalizeTaskLabel(name)
  const scope = '($source IS NULL OR s.system=$source) AND ($project IS NULL OR p.project_id=$project)'
  const filters = { $source:sourceSystem, $project:projectId }
  const incomplete = db.prepare(`SELECT 1 FROM history_sessions h JOIN session_refs s USING(session_ref_id)
    LEFT JOIN project_locations p ON p.canonical_path=s.cwd WHERE ${scope}
    AND (h.scan_complete=0 OR h.revision<>h.published_revision OR h.last_error IS NOT NULL
      OR EXISTS (SELECT 1 FROM history_messages m WHERE m.session_ref_id=h.session_ref_id AND m.ownership IN ('unprocessed','unresolved')))
    LIMIT 1`).get(filters)
  if (incomplete) return false

  const historical = db.prepare(`SELECT h.session_task_id,h.session_ref_id,h.title,h.goal,h.state,h.context_version,l.task_id,
      COALESCE(${taskExecutorRef('l')},h.session_ref_id) AS executor_ref
    FROM session_tasks h JOIN session_refs s USING(session_ref_id)
    LEFT JOIN project_locations p ON p.canonical_path=s.cwd
    LEFT JOIN task_sources l ON l.source_key=${historyBindingKey('h')} WHERE ${scope} AND ${range.executionHistorySql('h')}`).iterate({...filters,...range.params})
  let matched = false
  for (const row of historical) {
    if (normalizeTaskLabel(row.title) !== label && normalizeTaskLabel(row.goal) !== label) continue
    if (row.session_task_id !== target.sessionTaskId || row.session_ref_id !== (target.historySessionRefId ?? target.sessionRefId)
      || row.executor_ref !== target.sessionRefId
      || row.context_version !== target.contextVersion || row.task_id !== target.taskId
      || row.state === 'cancelled') return false
    matched = true
  }
  if (!matched) return false

  const ledger = db.prepare(`${taskExecutors} SELECT t.task_id,t.objective FROM targets t
    WHERE ($source IS NULL OR t.executor_system=$source) AND ($project IS NULL OR t.project_id=$project) AND t.task_state NOT IN ('cancelled','merged') AND ${eligibleLedgerSource} AND ${validLedgerBinding}`).iterate(filters)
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
  const range = new MemoryProjectScope(db, project, system)
  const query = usesExecutionSearch(service, args) ? requireExecutionQuery(args.query) : null
  const automatic = !taskId && !historyId && !sessionId && args.intent !== 'new' && args.sessionAction !== 'new'
  const objectiveNames = args.objective && (automatic || args.includeNamedAlternatives) ? quotedTaskNames(args.objective) : undefined
  const quotedNames = automatic ? objectiveNames?.retrieval : undefined
  const namedAlternatives = args.includeNamedAlternatives && quotedNames?.length === 2
    && normalizeTaskLabel(quotedNames[0]) !== normalizeTaskLabel(quotedNames[1]) ? quotedNames : null
  const historicalLabels = args.includeNamedAlternatives && objectiveNames?.labels.size ? new Map() : null
  // A Task moves to the history lane only if that history is eligible for the same request.
  const bySession = !!sessionId && !taskId && !historyId
  const linkedHistory = query !== null || bySession ? `AND NOT EXISTS (
    SELECT 1 FROM task_sources link JOIN session_tasks h ON h.session_ref_id=link.session_ref_id AND link.source_key=${historyBindingKey('h')}
    WHERE link.task_id=t.task_id ${bySession ? 'AND h.session_ref_id=t.executor_ref' : ''}
      AND ${range.executionHistorySql('h',bySession)}
  )` : ''
  const search = query !== null ? compileHistorySearch(query, quotedNames, args.queryWeights) : null
  const eligible = `FROM targets t ${sessionId !== null ? 'JOIN session_refs s ON s.session_ref_id=t.executor_ref' : ''}
    WHERE (t.task_state NOT IN ('cancelled','merged') OR t.task_id=?)
    AND ${eligibleLedgerSource} AND ${validLedgerBinding}
    AND (? IS NULL) AND (? IS NULL OR t.task_id=?) AND (? IS NULL OR t.project_id=?)
    ${sessionId !== null ? 'AND s.external_id=?' : ''} AND (? IS NULL OR t.executor_system=?)
    ${linkedHistory}`
  const params = [...(linkedHistory ? [range.params] : []),taskId,historyId,taskId,taskId,project,project,...(sessionId !== null ? [sessionId] : []),system,system]
  let rows, ledgerHasMore
  if (search) {
    const objectives = db.prepare(`${taskExecutors} SELECT t.task_id,t.objective,t.updated_at ${eligible}`)
    objectives.setReturnArrays(true)
    const { items, hasMore } = executionTaskPage(objectives.iterate(...params), search, args.objective, offset, limit)
    ledgerHasMore = hasMore
    rows = db.prepare(`${taskExecutors} SELECT t.task_id,t.objective,t.project_id,t.task_state,t.executor_system
      FROM json_each(?) page JOIN targets t ON t.task_id=page.value ORDER BY CAST(page.key AS INTEGER)`)
      .all(JSON.stringify(items.map(item => item.id)))
    for (const [index, row] of rows.entries()) row.textMatch = items[index].textMatch
  } else {
    rows = db.prepare(`${taskExecutors} SELECT t.* ${eligible}
      ORDER BY CASE WHEN t.objective=? THEN 0 ELSE 1 END,t.updated_at DESC,t.task_id LIMIT ? OFFSET ?`)
      .all(...params, args.objective ?? '',limit + 1,offset)
    ledgerHasMore = rows.length > limit
  }
  const candidates = new Map()
  const conflict = { blocked:true, code:'EXECUTION_SCOPE_CONFLICT', reason:'指定的任务、历史目标或原生会话与项目、来源或其他身份冲突，请核对后重新选择。' }
  const task = taskId && db.prepare(`${taskExecutors} SELECT t.*, ${validLedgerBinding} AS valid_binding FROM targets t WHERE t.task_id=?`).get(taskId)
  const original = historyId && db.prepare('SELECT 1 FROM session_tasks WHERE session_task_id=?').get(historyId)
  const sessions = sessionId ? db.prepare('SELECT * FROM session_refs WHERE external_id=?').all(sessionId) : []
  const sources = sessions.filter(source => system === null || source.system === system)
  const missing = taskId && !task || historyId && !original || sessionId && !sessions.length && (taskId || historyId)
  let identityConflict = null
  if (!missing && (
    task && (!task.valid_binding || project !== null && task.project_id !== project || system !== null && task.executor_system !== system)
    || sessions.length && !sources.length
  )) identityConflict = conflict
  const sourceFor = id => db.prepare(`${taskExecutors} SELECT s.*,e.worker_policy_json,e.step_id,e.execution_id,e.execution_state
    FROM targets t JOIN session_refs s ON s.session_ref_id=t.executor_ref
    LEFT JOIN execution_sessions es ON es.session_ref_id=s.session_ref_id AND es.role='executor'
    LEFT JOIN executions e ON e.execution_id=es.execution_id AND e.task_id=t.task_id
    WHERE t.task_id=? ORDER BY e.attempt_no DESC LIMIT 1`).get(id)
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
    const entryReason = taskId || sessionId ? 'explicit-id' : row.objective === args.objective ? 'objective-equality' : row.textMatch ? 'ledger-text-match' : 'recent-ledger'
    const candidate = attach({ candidateId: row.task_id, taskId: row.task_id, projectId: row.project_id, objective: row.objective,
      state: row.task_state, sourceSystem: row.executor_system, objectiveSimilarity: score,
      sources: [{ type: 'ledger', taskId: row.task_id }],
      ...row.textMatch, entry: { reason: entryReason }, isFallback: entryReason === 'recent-ledger',
      objectiveCompatible: !!taskId || score >= service.config.routeResumeThreshold }, row.executor_system && sourceFor(row.task_id))
    candidates.set(candidate.candidateId,candidate)
  }
  const history = query !== null
    ? service.ledger.history.list({
        query, rawSearch: true, _executionScope: true, limit, offset, _window: limit, sourceSystem: system, projectId: project, _includeMatchedIds: true,
      }, search)
    : null
  const ranked = history && new Map(history.records.map((record, index) => [record.id, { record, index }]))
  const historySelect = `SELECT h.*,s.system,s.external_id,s.cwd,s.source_kind,s.native_status,l.task_id,p.project_id
    FROM session_tasks h JOIN session_refs s USING(session_ref_id)
    LEFT JOIN task_sources l ON l.source_key=${historyBindingKey('h')}
    LEFT JOIN project_locations p ON p.canonical_path=s.cwd`
  const originalSession = !!(historyId || sessionId)
  const historyFilter = `WHERE (? IS NULL OR h.session_task_id=?) AND (? IS NULL OR s.external_id=?) AND (? IS NULL OR s.system=?)
      AND (? IS NULL OR p.project_id=?) AND (? IS NULL OR l.task_id=?) AND ${range.executionHistorySql('h',originalSession)}`
  const filterParams = [historyId,historyId,sessionId,sessionId,system,system,project,project,taskId,taskId]
  const historical = history
    ? db.prepare(`${historySelect} JOIN json_each(?) rank ON h.session_task_id=rank.value
        ORDER BY CAST(rank.key AS INTEGER)`).all(JSON.stringify([...ranked.keys()]))
    : db.prepare(`${historySelect} ${historyFilter}
        ORDER BY CASE WHEN h.goal=? OR h.title=? THEN 0 ELSE 1 END,h.last_activity_at DESC,h.session_task_id LIMIT ? OFFSET ?`)
      .all(range.params, ...filterParams, args.objective ?? '', args.objective ?? '', limit + 1, offset)
  if (history && historical.length < limit && !history.hasMore) {
    const remaining = limit - historical.length
    const fallbackOffset = Math.max(0, offset - history.total)
    const fallback = db.prepare(`${historySelect} JOIN history_sessions imported ON imported.session_ref_id=h.session_ref_id
      ${historyFilter} AND h.session_task_id NOT IN (SELECT value FROM json_each(?))
      ORDER BY h.last_activity_at DESC,h.session_task_id LIMIT ? OFFSET ?`)
      .all(range.params, ...filterParams, JSON.stringify(history.matchedIds), remaining, fallbackOffset)
    historical.push(...fallback)
  }
  for (const row of historical.slice(0,limit)) {
    const linked = row.task_id ? service.ledger.getTask(row.task_id) : null
    if (project !== null && linked && linked.projectId !== project) continue
    const key = linked?.taskId ?? row.session_task_id
    const messages = db.prepare(`SELECT m.message_id,m.evidence_id,m.source_order FROM session_task_messages l
      JOIN history_messages m USING(message_id) WHERE l.session_task_id=? AND ${range.messageSql('m')} ORDER BY m.source_order DESC LIMIT 8`).all(range.params,row.session_task_id)
    const score = originalSession ? 1 : Math.max(objectiveScore(args.objective,row.goal),objectiveScore(args.objective,row.title),
      linked ? objectiveScore(args.objective,linked.objective) : 0)
    const hit = ranked?.get(row.session_task_id)?.record
    const existing = candidates.get(key)
    const candidate = attach({ ...existing, candidateId:key, taskId:linked?.taskId ?? null, sessionTaskId:row.session_task_id,
      sourceKey:`history:${row.session_task_id}`, historySessionRefId:row.session_ref_id, projectId:linked?.projectId ?? row.project_id ?? null,
      title:row.title, objective:linked?.objective ?? row.goal, summary:row.summary, state:linked?.state ?? 'open', historicalState:row.state,
      contextVersion:row.context_version, messages, objectiveSimilarity:Math.max(existing?.objectiveSimilarity ?? 0,score),
      sources: [...(existing?.sources ?? []), { type: 'history', sessionTaskId: row.session_task_id }],
      entry: { reason: hit ? 'text-match' : history ? 'recent-fallback' : historyId || sessionId || taskId ? 'explicit-id' : 'recent-history' },
      ...(hit ? { isFallback: false, matchedTerms: hit.matchedTerms, missingTerms: hit.missingTerms, match: hit.match, relevance: hit.relevance, preview: hit.preview, matchedEvidence: hit.matches }
        : history ? { isFallback: true } : {}),
      objectiveCompatible:originalSession || score>=service.config.routeResumeThreshold }, linked && !originalSession ? sourceFor(linked.taskId) ?? row : row)
    if (executionTargetConflict(service,args,candidate)) continue
    candidates.set(key,candidate)
    historicalLabels?.set(key, [row.title, row.goal])
  }
  // Missing IDs and contradictory IDs have different outcomes, independent of the requested page.
  const requiresHistory = historyId || task && sessionId && !sources.some(s=>s.session_ref_id===task.executor_ref)
  if (!missing && requiresHistory && !historical.length
    && !db.prepare(`${historySelect} ${historyFilter} LIMIT 1`).get(range.params,...filterParams)) identityConflict = conflict
  if (bySession && !candidates.size) {
    for (const source of sources) {
      const ref = source.session_ref_id
      const pinned = db.prepare('SELECT task_id FROM task_sources WHERE source_key=?').get(`session:${ref}`)
      const linked = pinned ?? db.prepare("SELECT task_id FROM task_sessions WHERE session_ref_id=? AND relation='executor' ORDER BY attached_at DESC,rowid DESC LIMIT 1").get(ref)
      if (linked && !db.prepare(`${taskExecutors} SELECT 1 FROM targets t JOIN session_refs s ON s.session_ref_id=?
        WHERE t.task_id=? AND (t.executor_ref=s.session_ref_id OR (t.executor_ref IS NULL AND NOT EXISTS(
          SELECT 1 FROM task_sessions active WHERE active.session_ref_id=s.session_ref_id AND active.relation='executor')))
          AND ${executionBindingMatches('t','s.session_ref_id')}`).get(ref,linked.task_id)) continue
      const owner = linked ? service.ledger.getTask(linked.task_id) : null
      // A fork source can retain its history binding without being the current executor.
      const excluded = project !== null && db.prepare(`SELECT 1 FROM task_sources l JOIN tasks t USING(task_id)
        LEFT JOIN session_tasks h ON l.source_key='history:'||h.session_task_id
        WHERE l.source_key LIKE 'history:%' AND (l.session_ref_id=? OR h.session_ref_id=?) AND t.project_id IS NOT ? LIMIT 1`).get(ref,ref,project)
      if (excluded || project !== null && (owner ? owner.projectId !== project
        : !db.prepare(`SELECT 1 FROM session_refs s WHERE s.session_ref_id=? AND ${range.sessionSql('s')}`).get(range.params,ref))) continue
      candidates.set(ref,attach({candidateId:ref,taskId:owner?.taskId ?? null,
        sourceKey:`session:${ref}`,projectId:owner?.projectId??project,objective:owner?.objective ?? args.objective,state:owner?.state ?? 'open',objectiveSimilarity:1,objectiveCompatible:true,
        sources:[],entry:{reason:'explicit-id'}},source))
    }
    if (sessions.length && !candidates.size) identityConflict = conflict
    if (!sessions.length && system && project === null) {
      const id = `native:${system}:${sessionId}`
      candidates.set(id,{candidateId:id,sessionId,sourceSystem:system,objective:args.objective,
        state:'open',objectiveSimilarity:1,objectiveCompatible:true,sourceKind:system==='codex'?'app_server_thread':null,
        sources:[{type:'native-session',sessionId}],entry:{reason:'explicit-id'}})
    }
  }
  // An exact historical name can still explain a source conflict without occupying a candidate slot.
  if (query && system && automatic && !offset && !candidates.size && db.prepare(`${historySelect}
    JOIN tasks owner_task ON owner_task.task_id=l.task_id
    WHERE (h.goal=? OR h.title=? OR owner_task.objective=?) AND ${range.executionHistorySql('h',true)}
      AND NOT (${range.executionHistorySql('h')}) LIMIT 1`).get(range.params,args.objective,args.objective,args.objective)) identityConflict=conflict
  const truncated = ledgerHasMore || (history ? history.scopeTotal > offset + limit : historical.length > limit)
  const coverage = { ...service.ledger.history.coverage({projectId:project,sourceSystem:system}), candidateLimit:limit,offset, truncated,
    candidateRangeComplete: offset === 0 && !truncated,
    supplementary:history?.supplementary ?? [], supplementaryTotal: history?.supplementaryTotal ?? 0,
    supplementaryHasMore: history?.supplementaryHasMore ?? false,
    nextOffset: truncated || history?.supplementaryHasMore ? offset + limit : null,
    lanes: { ledger: { returned:Math.min(rows.length,limit),hasMore:ledgerHasMore,nextOffset:ledgerHasMore?offset+limit:null },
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
      (a.entry.reason === 'recent-fallback' && b.entry.reason === 'recent-fallback' ? fallbackOrder.get(a.sessionTaskId) - fallbackOrder.get(b.sessionTaskId) : 0) ||
      // Stable sort retains the ledger page's retrieval order for text discovery.
      (search ? 0 : b.objectiveSimilarity - a.objectiveSimilarity || a.candidateId.localeCompare(b.candidateId))
  }), coverage }
  if (identityConflict) Object.assign(result,identityConflict,{candidates:[]})
  else result.candidates = result.candidates.map(target => observeExecutionTarget(db,target))
  if (args.includeNamedAlternatives && history?.evidenceTerms) result.evidenceTerms = history.evidenceTerms
  if (historicalLabels) {
    // A quoted goal can differ from both the history title and its linked ledger objective.
    const options = namedAlternatives?.map(name => ({ name, candidateIds: [] }))
    for (const candidate of result.candidates) {
      const labels = [candidate.objective, ...(historicalLabels.get(candidate.candidateId) ?? [])].map(normalizeTaskLabel)
      if (options) {
        for (const option of options) if (labels.includes(normalizeTaskLabel(option.name))) option.candidateIds.push(candidate.candidateId)
      } else if (labels.some(label => objectiveNames.labels.has(label))) candidate.namedByObjective = true
    }
    if (options) result.namedAlternatives = options
  }
  return result
}
