/** Synthetic memory sources and native-main requests. Keep answers and scoring outside the indexed corpus. */
const families = []
function item(id, title, quote, text, status = 'confirmed', projectId = 'harbor', sourceSystem = 'dsh') {
  const message = { id, text: quote, role: 'user', createdAt: '2026-10-10T00:00:00Z' }
  const sessionId = 's-' + id, task = 't-' + id
  families.push({ id, projectId, sessions: [{ id: sessionId, sourceSystem, title, messages: [message] }],
    sessionTasks: [{ id: task, sessionId, title, objective: title, summary: '', status: 'open', sourceMessageIds: [id] }],
    memories: text ? [{ id, status, text, sessionTaskId: task, evidence: [{ messageId: id, quote }] }] : [] })
}
item('locker','寄存规则','青松寄存的钥匙由值班员保管。','青松寄存的钥匙由值班员保管。')
item('boat','苇湾航标保养','苇湾航标保养时需要换黄铜垫圈。','需要换黄铜垫圈。')
item('seal','铜塔交接','铜塔交接用紫砂印。','铜塔交接用紫砂印。')
item('seal-draft','铜塔交接草议','铜塔交接或可改用石英印，尚未确认。','铜塔交接用石英印。','candidate')
item('seal-related','铜塔交接凭单','铜塔交接的凭单放进青色匣。','凭单放进青色匣。')
item('wrong-project','铜塔交接','铜塔交接用瓷印。','铜塔交接用瓷印。','confirmed','ridge')
item('wrong-source','铜塔交接','铜塔交接用木印。','铜塔交接用木印。','confirmed','harbor','codex')
item('p1','冬港调度','冬港调度先登记风速。','冬港调度先登记风速。')
item('p2','冬港调度班次','冬港调度再登记潮位。','冬港调度再登记潮位。')
item('p3','冬港调度移交单','冬港调度的移交单交给蒋工。','移交单交给蒋工。')
export const memoryCorpus = { datasetId: 'association-memories-20261216', families }
export const memoryCases = {
  direct: { query: '只用 memory_search 搜“青松寄存”，includeHistory=false。谁保管钥匙？说明记忆命中类型，引用原文 evidenceId。', terms: ['值班员','直接'], ids: ['locker'], searches: 1, reads: 0 },
  linked: { query: '用 memory_search 搜“苇湾航标”，说明找到的记忆是直接命中还是任务关联，按其引用用 memory_get 补读原文，回答要换什么并引用原文 evidenceId。', terms: ['黄铜垫圈','关联'], ids: ['boat'], searches: 1, reads: 1 },
  scoped: { query: '用 memory_search 搜“铜塔 交接”，queryWeights=[{"term":"铜塔","weight":4}]。仅查 projectId={{harbor}}、sourceSystem=dsh，补读也保留范围。比较直接与关联记忆、候选与已确认记录，用 memory_get 补读确认的印章和凭单原文，回答用哪种印、凭单放哪，标明各自命中类型和原文 evidenceId。', terms: ['紫砂印','青色匣','候选','直接','关联'], ids: ['seal','seal-related'], searches: 1, reads: 2 },
  pages: { query: '用 memory_search 搜“冬港调度”，始终 limit=1。说明第一页 remaining.taskLinked 的值及含义。保持历史首页，仅翻记忆直到末页，再保持记忆末页，仅翻历史直到末页。列出直接记忆登记的两个项目、关联记忆中的接收人、关联任务标题和各条原文 evidenceId，说明最后两组是否还有下一页。', terms: ['unknown','风速','潮位','蒋工','冬港调度移交单'], ids: ['p1','p2','p3'], searches: 5, reads: 0 },
}

/** Score visible replies against source evidence and actual native calls. Extra reads remain separate. */
export function scoreMemory(id, c, result, calls) {
  const text = result.text ?? ''
  const cited = c.ids.every(id => Object.entries(result.evidenceMap ?? {}).some(([key, message]) => message === id && text.includes(key)))
  const responses = (result.events ?? []).filter(e => e.type === 'tool/result').map(e => e.data.message)
  const errors = responses.filter(m => m.isError).length
  const searches = calls.filter(call => call.arguments.action === 'memory_search')
  const reads = calls.filter(call => call.arguments.action === 'memory_get')
  const output = searches.flatMap(call => {
    const message = responses.find(m => m.toolCallId === call.id)
    return !message || message.isError ? [] : [JSON.parse(message.content[0].text)]
  })
  const entries = output.flatMap(v => v.memories)
  const direct = entries.some(m => m.match.origin === 'direct')
  const linked = entries.some(m => m.match.origin === 'task-linked')
  const mixed = output.some(v => v.memoryPage.returned.direct && v.memoryPage.returned.taskLinked)
  const unknown = output[0]?.memoryPage.remaining.taskLinked === 'unknown'
  const offPage = output.some(v => v.memories.some(m => m.association && !v.sessionTasks.some(t => t.id === m.association.sessionTaskId)))
  const pagination = id !== 'pages' || (unknown && offPage && searches.every(({ arguments: args }) => args.limit === 1 && args.query === '冬港调度')
    && JSON.stringify(searches.map(({ arguments: args }) => [args.memoryOffset ?? 0, args.offset ?? 0])) === '[[0,0],[1,0],[2,0],[2,1],[2,2]]'
    && output.at(-1)?.memoryPage.hasMore === false && output.at(-1).historyPage.hasMore === false)
  const scope = id !== 'scoped' || (result.scopeProjectId && calls.every(({ arguments: args }) => args.projectId === result.scopeProjectId && args.sourceSystem === 'dsh')
    && searches.every(({ arguments: args }) => args.queryWeights?.some(w => w.term === '铜塔' && w.weight === 4))
    && entries.some(m => m.state === 'candidate') && entries.some(m => m.state === 'confirmed') && !/瓷印|木印/u.test(text))
  const origin = id === 'direct' ? direct && !linked && searches[0].arguments.includeHistory === false
    : id === 'linked' ? linked && !direct : id === 'scoped' ? mixed : direct && linked
  const answer = c.terms.every(term => text.includes(term))
  const extra = Math.max(0, searches.length - c.searches) + Math.max(0, reads.length - c.reads)
  const dispatches = calls.filter(call => call.arguments.action === 'execute').length
  return { cited, answer, origin, pagination, scope: !!scope, extra, errors, unknown, offPage, mixed, dispatches,
    searches: searches.length, reads: reads.length, toolCalls: calls.length,
    success: !!(result.ok && answer && cited && origin && pagination && scope && !errors && !dispatches && reads.length >= c.reads) }
}
