/** Invoke the production route with read-only synthetic session headers and an isolated association probe. */
export async function route(v, id, c) {
  const f = v.fixtures[id], s = f.service, calls = []
  s.context = { sessionController: { prompt() { throw new Error('No dispatch') }, resolveAgent() { throw new Error('No dispatch') } }, agentDefaultModel: { currentSelection: () => v.harness.selection },
    sessionPersistence: { stat: async sid => f.maps.sessions.has(sid) ? { eventCount: 1 } : null,
      open: async () => ({ header: { agentPreset: 'standard' }, close() {} }) },
    agents: { get: () => ({ status: 'idle', session: {} }) }, agentPresets: { presetForSession: () => 'standard' },
    workingDirectory: { get: () => f.root }, subagents: { startActivation() { throw new Error('Unexpected dispatch') } } }
  s.config = { ...s.config, semanticRoutingEnabled: true, taskAssociationInputChars: c.budget ?? 48000 }
  s.analysisRuns.run = async options => {
    const request = { ...options, instructions: options.instructions + (options.defaultLanguage ? v.language(options) : '') }
    const entry = { request }
    calls.push(entry)
    try { return entry.result = await v.harness.infer(request) }
    catch (error) {
      entry.result = error.measurement ?? { error: error.message }
      const fault = entry.result.error
      if (fault?.name === 'AnalysisOutputError') throw Object.assign(new v.errors.AnalysisOutputError(fault.reason, fault.message), { actualChars: fault.actualChars })
      if (fault?.name === 'TimeoutError') throw new DOMException(fault.message, fault.name)
      if (fault?.name === 'AnalysisModelError') throw new v.errors.AnalysisModelError('task-association', 'error', fault)
      throw error
    } finally {
      // A callback cannot cross the HTTP interface. Restore activation from the native session observer.
      if (entry.result?.available) options.onAssociationStart?.(entry.result.sessionId)
    }
  }
  const response = await s.operate({ action: 'route', ...(f.request ?? { objective: c.objective, query: c.query }) })
  const association = response.discovery.association
  const success = response.decision.action === c.expected
    && (!c.insufficientId || association.status === 'insufficient' && association.candidateIds.includes(c.insufficientId))
    && (!c.target || response.target?.sessionTaskId === c.target)
  const call = calls[0]
  const inputLimit = association.failure?.reason === 'input-limit' || (call && JSON.stringify(call.request.input).length > call.request.maxInputChars)
  return { raw: { calls, response }, attempts: calls.flatMap(item => item.result.attempts ?? []), success,
    complete: ['complete','insufficient'].includes(association.status) && response.code !== 'EXECUTION_ASSOCIATION_INVALID',
    inputLimit: !!inputLimit, outputLimit: !!(association.failure?.reason === 'output-limit' || call?.result?.error?.reason === 'too-large'),
    falseBlock: ['continue', 'new-session'].includes(c.expected) && response.blocked === true, wrongTarget: !!response.target && response.target.sessionTaskId !== c.target }
}
