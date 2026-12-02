/** Frozen synthetic cases for history expression, locality, topics and real candidate pagination. */
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { mean, familyInterval } from './score.js'

export function historyRelevanceCorpus(confirm = false) {
  const vocabulary = confirm
    ? [['parcel', 'insurance'], ['sensor', 'calibration'], ['backup', 'rotation'], ['ticket', 'priority'], ['catalog', 'indexing'], ['access', 'renewal'], ['report', 'pagination'], ['booking', 'precision']]
    : [['invoice', 'rounding'], ['export', 'charset'], ['upload', 'protocol'], ['payment', 'approval'], ['table', 'encoding'], ['refund', 'policy'], ['stream', 'format'], ['document', 'layout']]
  const families = [], cases = []
  for (const [i, [a, b]] of vocabulary.entries()) {
    const family = { id: `relevance-${confirm ? 'confirm' : 'explore'}-${i}`, sessions: [], sessionTasks: [], memories: [] }
    family.projectId = family.id
    const add = (kind, key, title, texts, summary = '') => {
      const id = `${family.id}-${kind}-${key}`, sessionId = id + '-session'
      const messages = texts.map((text, j) => ({ id: id + '-m' + j, text, role: 'user', createdAt: key === 'target' ? '2026-08-01T00:00:00Z' : '2026-10-01T00:00:00Z' }))
      family.sessions.push({ id: sessionId, projectId: `${family.id}-${kind}`, title, sourceSystem: i % 2 ? 'codex' : 'dsh', messages })
      family.sessionTasks.push({ id, sessionId, title, objective: 'Maintain settings', summary, status: 'open', sourceMessageIds: messages.map(row => row.id) })
      return id
    }
    for (const kind of ['equality', 'phrase', 'coverage', 'distance', 'topic']) {
      const query = kind === 'topic' ? '帮我查一下任务调度规则' : `${a} ${b}`
      const title = kind === 'equality' ? query : kind === 'phrase' ? `Maintain ${query} rules` : 'Operations'
      const texts = kind === 'topic' ? ['任务调度配置说明'] : kind === 'coverage' ? [`${a} applies to ${b}.`] : kind === 'distance' ? [`${b} rule for ${a}.`] : [query]
      const target = add(kind, 'target', title, texts)
      if (kind === 'equality' || kind === 'phrase') add(kind, 'noise', a, [`${a} separately ${b}.`], `${a} separately ${b}`)
      else if (kind === 'coverage') add(kind, 'noise', 'Operations', [a, b])
      else if (kind === 'distance') add(kind, 'noise', 'Operations', [`${b} ${'context '.repeat(15)}${a}.`])
      else add(kind, 'noise', 'Operations', ['调度规则设置说明'])
      cases.push({ id: `${family.id}-${kind}`, familyId: family.id, kind, query, target,
        sessionIds: family.sessions.slice(-2).map(row => row.id) })
    }
    families.push(family)
  }
  return { corpus: { datasetId: `r022-history-relevance-${confirm ? 'confirmation' : 'exploration'}-v1`, synthetic: true, families }, cases }
}

export async function runHistoryRelevance(source, output, label, confirm = false) {
  mkdirSync(output, { recursive: true })
  const data = historyRelevanceCorpus(confirm)
  const manifest = { label, source: sourceManifest(source), datasetSha256: digest(JSON.stringify(data)),
    protocol: { repeats: 3, archived: [false, true], limits: [1, 10, 20, 50], lanes: ['history', 'memory', 'discover'],
      metrics: 'MRR and recall in actual returned pages; no model or native worker runs.' }, cases: data.cases }
  writeFileSync(path.join(output, label + '-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  const rows = []
  for (const archived of [false, true]) for (let repeat = 0; repeat < 3; repeat++) {
    const f = await createFixture(data.corpus, { source, coldBodies: archived })
    try {
      for (const item of data.cases) for (const limit of [1, 10, 20, 50]) for (const lane of ['history', 'memory', 'discover']) {
        const request = { query: item.query, objective: 'Continue the described work', projectId: f.maps.projects.get(item.id), limit, rawSearch: true }
        const start = performance.now()
        let response, error
        try {
          if (lane === 'history') response = await f.service.operate({ ...request, action: 'search_history' })
          else if (lane === 'memory') response = await f.service.operate({ ...request, action: 'memory_search' })
          else response = await f.service.readQuery('discover', request)
        } catch (failure) { error = { message: failure.message, code: failure.code } }
        const records = lane === 'discover' ? response?.candidates : lane === 'memory' ? response?.sessionTasks : response?.results
        const ids = (records ?? []).map(row => row.sessionTaskId ?? row.id)
        const rank = ids.indexOf(item.target) + 1
        const row = { label, archived, repeat, id: item.id, familyId: item.familyId, kind: item.kind, lane, limit,
          ms: performance.now() - start, rank: rank || null, rr: rank ? 1 / rank : 0, recall: Number(rank > 0), ids, error, response }
        rows.push(row)
        appendFileSync(path.join(output, label + '.jsonl'), JSON.stringify(row) + '\n')
      }
    } finally { await f.close() }
  }
  const summary = ['equality', 'phrase', 'coverage', 'distance', 'topic'].map(kind => {
    const group = rows.filter(row => row.kind === kind && row.lane === 'history' && row.limit === 20)
    return { kind, mrr: mean(group.map(row => row.rr)), recall: mean(group.map(row => row.recall)), interval: familyInterval(group, 'rr'), observations: group.length }
  })
  const result = { label, summary, errors: rows.filter(row => row.error).length, observations: rows.length }
  writeFileSync(path.join(output, label + '-summary.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(result))
}
if (process.argv[1] === import.meta.filename) await runHistoryRelevance(path.resolve(process.argv[2]), path.resolve(process.argv[3]), process.argv[4], process.argv[5] === 'confirm')
