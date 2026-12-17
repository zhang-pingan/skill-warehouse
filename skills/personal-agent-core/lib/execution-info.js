/** The decision score is model confidence when available, otherwise objective similarity. */
export const executionConfidence = candidate => candidate.associationConfidence ?? candidate.objectiveSimilarity ?? 0

/** Keep distinct identities. A history entry without a separate history ID uses candidateId for that task. */
export function associationCandidateView(candidate) {
  const { candidateId, taskId, sessionTaskId, sessionId, sourceSystem, title, objective, summary, state, historicalState,
    isFallback = false, entry, matchedTerms, missingTerms, match, relevance, matchedEvidence } = candidate
  const history = ['text-match', 'recent-fallback', 'recent-history'].includes(entry?.reason)
  const ledger = ['objective-equality', 'ledger-text-match', 'recent-ledger'].includes(entry?.reason)
  const view = { candidateId, sessionId, sourceSystem, title, objective, summary, state, historicalState,
    isFallback, entry, matchedTerms, missingTerms }
  if (match) view.match = Object.fromEntries(Object.entries(match).filter(([, value]) => !Array.isArray(value) || value.length))
  if (candidate.namedByObjective) view.namedByObjective = true
  if (taskId && (taskId !== candidateId || !(ledger || history && sessionTaskId !== candidateId))) view.taskId = taskId
  if (sessionTaskId && (sessionTaskId !== candidateId || !history || taskId)) view.sessionTaskId = sessionTaskId
  if (relevance?.expression) view.relevance = { expression: relevance.expression }
  if (matchedEvidence?.length) view.matchedEvidence = matchedEvidence.map(hit =>
    ({ evidenceId: hit.evidenceId, snippet: hit.snippet, truncated: hit.snippetTruncated }))
  for (const [key, value] of Object.entries(view)) {
    if (value == null || value === '' || typeof value === 'object' && !Object.keys(value).length) delete view[key]
  }
  return view
}

/** Explain a resolution without turning lexical evidence into execution authority. */
export function explainExecutionResolution(result, discovery, args, config) {
  const candidates = discovery?.candidates ?? []
  const coverage = result.coverage ?? discovery?.coverage ?? null
  const summary = candidates.slice(0, 3).map(item => ({ candidateId: item.candidateId, taskId: item.taskId ?? null,
    sessionTaskId: item.sessionTaskId ?? null, sessionId: item.sessionId ?? null, sourceSystem: item.sourceSystem ?? null,
    title: item.title ?? null, objective: String(item.objective ?? '').slice(0, 500),
    sources: item.sources ?? [], entry: item.entry ?? null, isFallback: item.isFallback ?? false,
    matchedTerms: item.matchedTerms ?? [], missingTerms: item.missingTerms ?? [], match: item.match ?? null,
    relevance: item.relevance ?? null, objectiveSimilarity: item.objectiveSimilarity ?? null,
    associationConfidence: item.associationConfidence ?? null, compatible: item.associationConfidence === undefined ? null : item.objectiveCompatible,
    ...(item.evidenceSufficient === undefined ? {} : { evidenceSufficient: item.evidenceSufficient }),
    reason: item.semanticReason ?? null, analysisSessionId: item.analysisSessionId ?? null,
    evidenceIds: (item.matchedEvidence ?? []).map(hit => hit.evidenceId) }))
  const association = discovery?.association ?? { status: 'not-run', reason: 'explicit-native-id' }
  const next = []
  const detail = request => ({ ...request, ...(args.projectId == null ? {} : { projectId: args.projectId }), ...(args.sourceSystem == null ? {} : { sourceSystem: args.sourceSystem }) })
  if (result.clarificationRequired) next.push({ action: 'clarify', candidateIds: (result.candidates ?? []).map(item => item.candidateId) })
  else if (result.blocked) {
    if (coverage?.nextOffset !== null && coverage?.nextOffset !== undefined) next.push({ kind: 'search-candidates', request: {
      action: 'route',
      ...Object.fromEntries(['query','queryWeights','objective','projectId','sourceSystem','limit','taskId','sessionTaskId','sessionId','intent','sessionAction'].filter(key => args[key] !== undefined).map(key => [key, args[key]])),
      offset: coverage.nextOffset } })
    for (const lead of coverage?.supplementary?.slice(0, 3) ?? []) next.push({ kind: 'read-source', request: detail({ action: 'memory_get', historyMessageId: lead.historyMessageId ?? lead.id }) })
    if (association.status === 'insufficient') {
      for (const row of candidates.filter(item => item.evidenceSufficient === false)) {
        const { candidateId, sessionTaskId, taskId } = row
        const check = { candidateId, reason: row.semanticReason }
        if (sessionTaskId) {
          next.push({ kind: 'read-task', ...check, request: detail({ action: 'memory_get', sessionTaskId }) })
          for (const { evidenceId } of row.matchedEvidence ?? []) next.push({ kind: 'read-source', candidateId,
            request: detail({ action: 'memory_get', sessionTaskId, evidenceId, contextLimit: 0 }) })
        } else if (taskId) next.push({ kind: 'read-task', ...check, request: detail({ action: args.projectId || args.sourceSystem ? 'memory_get' : 'get_task', taskId }) })
      }
    } else {
      const lead = summary.find(item => item.sessionTaskId) ?? summary.find(item => item.taskId)
      if (lead?.sessionTaskId) next.push({ kind: 'read-task', request: detail({ action: 'memory_get', sessionTaskId: lead.sessionTaskId }) })
      else if (lead?.taskId && association.failure) next.push({ kind: 'read-task',
        request: detail({ action: args.projectId || args.sourceSystem ? 'memory_get' : 'get_task', taskId: lead.taskId }) })
    }
    if (association.failure) {
      const { reason } = association.failure
      const action = reason === 'timeout' ? 'check-association-timeout' : reason === 'model-failure' ? 'check-model-and-connection'
        : reason === 'invalid-response' ? 'inspect-association-response' : reason === 'invalid-identity' ? 'verify-original-identity' : 'refine-query-or-verify-id'
      next.push({ action, reason, keepFilters: true })
    } else if (association.status === 'insufficient') {
      next.push({ action: 'verify-id-or-clarify', candidateIds: association.candidateIds, keepFilters: true })
    } else if (result.waiting) next.push({ action: 'wait-for-original-execution' })
    else if (result.code === 'EXECUTION_SESSION_ARCHIVED') next.push({ action: 'restore-original-session' })
    else if (result.code?.includes('DISCOVERY') || result.code === 'EXECUTION_TARGET_NOT_FOUND') next.push({ action: 'inspect-coverage-and-refine-query', keepFilters: true })
    else if (['EXECUTION_SCOPE_CONFLICT','EXECUTION_TARGET_CHANGED'].includes(result.code)) next.push({ action: 'verify-original-identity', code: result.code, keepFilters: true })
    else next.push({ action: 'resolve-original-target-state', code: result.code })
  }
  const stage = association.status === 'failed' || association.status === 'invalid' || result.code?.includes('ASSOCIATION') ? 'association'
    : result.clarificationRequired ? 'clarification'
      : result.code?.includes('DISCOVERY') || ['EXECUTION_TARGET_NOT_FOUND','EXECUTION_SCOPE_CONFLICT'].includes(result.code) ? 'discovery'
        : result.blocked ? 'native-preflight' : 'resolved'
  return { ...result, discovery: { candidateCount: candidates.length, shown: summary.length,
    omitted: candidates.length - summary.length, association, candidates: summary },
    decision: { stage, action: result.clarificationRequired ? 'clarify' : result.blocked ? 'blocked' : result.continuing ? 'continue' : result.fork ? 'fork' : result.policy?.worker === 'internal' ? 'internal' : 'new-session',
      code: result.code ?? null, explicitTarget: !!(args.taskId || args.sessionTaskId || args.sessionId),
      scoreBasis: args.taskId || args.sessionTaskId || args.sessionId ? 'explicit-id' : association.status === 'complete' || association.status === 'insufficient' ? 'model-confidence' : association.failure ? null : 'objective-similarity',
      resumeThreshold: config.routeResumeThreshold, ambiguityGap: config.routeAmbiguityGap,
      exactNameVerified: coverage?.exactNameVerified ?? false, next } }
}
