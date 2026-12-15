/** The decision score is model confidence when available, otherwise objective similarity. */
export const executionConfidence = candidate => candidate.associationConfidence ?? candidate.objectiveSimilarity ?? 0

/** Keep task identity and matching evidence in the recorded association request, omitting execution-only settings. */
export function associationCandidateView(candidate) {
  return { candidateId: candidate.candidateId, taskId: candidate.taskId ?? null, sessionTaskId: candidate.sessionTaskId ?? null,
    sessionId: candidate.sessionId ?? null, sourceSystem: candidate.sourceSystem ?? null,
    title: candidate.title ?? null, objective: candidate.objective, summary: candidate.summary ?? null,
    state: candidate.state, historicalState: candidate.historicalState ?? null, isFallback: candidate.isFallback ?? false,
    entry: candidate.entry, objectiveSimilarity: candidate.objectiveSimilarity,
    matchedTerms: candidate.matchedTerms ?? [], missingTerms: candidate.missingTerms ?? [], match: candidate.match ?? null,
    relevance: candidate.relevance ?? null,
    matchedEvidence: (candidate.matchedEvidence ?? []).map(hit => ({ evidenceId: hit.evidenceId, snippet: hit.snippet, truncated: hit.snippetTruncated })) }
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
    for (const candidate of summary.filter(item => item.sessionTaskId).slice(0, 1)) next.push({ kind: 'read-task', request: detail({ action: 'memory_get', sessionTaskId: candidate.sessionTaskId }) })
    if (association.status === 'failed' || association.status === 'invalid') next.push({ action: 'retry-association-after-recovery', code: result.code })
    else if (result.waiting) next.push({ action: 'wait-for-original-execution' })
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
      scoreBasis: args.taskId || args.sessionTaskId || args.sessionId ? 'explicit-id' : association.status === 'complete' ? 'model-confidence' : 'objective-similarity',
      resumeThreshold: config.routeResumeThreshold, ambiguityGap: config.routeAmbiguityGap,
      exactNameVerified: coverage?.exactNameVerified ?? false, next } }
}
