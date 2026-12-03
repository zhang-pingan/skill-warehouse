/** Paired task-ranking probes with frozen synthetic topics and production pagination. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { mean, familyInterval } from './score.js'

const topics = {
  explore: [['蓝杉','时间','上线'],['northstar','status','deployment'],['白鹭','规则','审批'],['granite','format','delivery'],['红枫','配置','发布'],['cedar','report','review'],['紫藤','记录','核对'],['cobalt','policy','revision'],['海棠','进度','验收'],['saffron','schedule','release'],['银杏','说明','维护'],['juniper','setting','migration']],
  confirm: [['雪松','时间','回滚'],['quartz','status','rollout'],['青禾','规则','检查'],['topaz','format','transfer'],['云雀','配置','部署'],['birch','report','approval'],['星河','记录','清理'],['indigo','policy','update'],['晨露','进度','交付'],['willow','schedule','launch'],['松涛','说明','修订'],['marble','setting','upgrade']],
}

/** Keep target labels outside the corpus used to populate the production database. */
export function termDiscriminationCorpus(split = 'explore') {
  const families = [], cases = []
  for (const [i, [rare, common, absent]] of topics[split].entries()) {
    const family = { id: `r023-${split}-${i}`, sessions: [], sessionTasks: [], memories: [] }
    const add = (kind, suffix, title, texts, { goal = 'Maintain records', summary = '', target = false } = {}) => {
      const id = `${family.id}-${kind}-${suffix}`, projectId = `${family.id}-${kind}`
      const messages = texts.map((text, j) => ({ id: `${id}-m${j}`, role: 'user', text,
        createdAt: target ? '2026-08-01T00:00:00Z' : '2026-10-01T00:00:00Z' }))
      family.sessions.push({ id, title, projectId, sourceSystem: i % 2 ? 'codex' : 'dsh', messages })
      family.sessionTasks.push({ id, sessionId: id, title, objective: goal, summary, status: 'open', sourceMessageIds: messages.map(row => row.id) })
      return id
    }
    for (const kind of ['rare', 'distributed', 'coverage', 'expression', 'same-terms', 'rare-noise']) {
      const query = `${rare} ${common} ${absent}`
      let target
      if (kind === 'rare') target = add(kind, 'target', `${rare} operations`, [rare], { target: true })
      if (kind === 'distributed') target = add(kind, 'target', 'Operations', [rare, `${rare} details`, rare.repeat(5)], { target: true })
      if (kind === 'coverage') target = add(kind, 'target', 'Operations', [rare, common], { target: true })
      if (kind === 'expression') target = add(kind, 'target', query, [query], { target: true })
      if (kind === 'same-terms') target = add(kind, 'target', query, [query], { target: true })
      if (kind === 'rare-noise') target = add(kind, 'target', `${common} ${absent}`, [`${common} ${absent}`], { target: true })
      for (let j = 0; j < 24; j++) {
        const text = kind === 'same-terms' ? `${absent} separate ${rare} then ${common}` : common
        add(kind, `noise-${j}`, 'Operations', [text], { summary: text })
      }
      if (kind === 'rare-noise') add(kind, 'rare-distractor', 'Unrelated operations', [`${rare} is mentioned here; this is a separate task.`])
      cases.push({ id: `${family.id}-${kind}`, familyId: family.id, kind, query, target, projectId: `${family.id}-${kind}` })
    }
    families.push(family)
  }
  return { corpus: { synthetic: true, datasetId: `r023-idf-${split}-v1`, families }, cases }
}

/** Measure actual history, memory-history and execution-discovery pages, retaining full match sets. */
export async function runTermDiscrimination(source, output, label, split = 'explore') {
  mkdirSync(output, { recursive: true })
  const data = termDiscriminationCorpus(split)
  const manifest = { label, source: sourceManifest(source), datasetSha256: digest(JSON.stringify(data)), split,
    protocol: { repeats: 3, archived: [false, true], limits: [1, 10, 20, 50], lanes: ['history', 'memory', 'discover'],
      primary: 'Family-paired MRR at K=20 across the rare and distributed ranking cases; guards reported independently.',
      gates: { mrrGain: 0.05, paired95LowerGreaterThan: 0, criticalRegressions: 0, p95Increase: 0.10, tokenIncrease: 0.10 } }, cases: data.cases }
  writeFileSync(path.join(output, label + '-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  const rows = []
  for (const archived of [false, true]) for (let repeat = 0; repeat < 3; repeat++) {
    const f = await createFixture(data.corpus, { source, coldBodies: archived })
    try {
      for (const item of data.cases) {
        const request = { query: item.query, objective: `Continue ${item.query}`, projectId: f.maps.projects.get(item.projectId) }
        const all = await f.service.operate({ action: 'search_history', ...request, limit: 100 })
        const matchSet = all.results.map(row => ({ id: row.id, matchedTerms: row.matchedTerms, missingTerms: row.missingTerms,
          matchCount: row.matchCount, evidence: row.matches.map(hit => hit.evidenceId) })).sort((a,b) => a.id.localeCompare(b.id))
        for (const limit of [1, 10, 20, 50]) for (const lane of ['history', 'memory', 'discover']) {
          const started = performance.now()
          const response = lane === 'discover' ? await f.service.readQuery('discover', { ...request, limit })
            : await f.service.operate({ action: lane === 'history' ? 'search_history' : 'memory_search', ...request, limit })
          const records = lane === 'discover' ? response.candidates : lane === 'memory' ? response.sessionTasks : response.results
          const ids = records.map(row => row.sessionTaskId ?? row.id)
          const rank = ids.indexOf(item.target) + 1
          const row = { label, split, archived, repeat, id: item.id, familyId: item.familyId, kind: item.kind, lane, limit,
            ms: performance.now() - started, rank: rank || null, rr: rank ? 1 / rank : 0, recall: Number(rank > 0), ids,
            total: all.total, matchSet, firstRelevance: records[0]?.relevance, retrieval: response.historyRetrieval ?? response.retrieval ?? response.coverage?.historyRetrieval }
          rows.push(row)
          appendFileSync(path.join(output, label + '.jsonl'), JSON.stringify(row) + '\n')
        }
        const recent = await f.service.operate({ action: 'search_history', ...request, sort: 'recent', limit: 100 })
        appendFileSync(path.join(output, label + '-recent.jsonl'), JSON.stringify({ id: item.id, archived, repeat, ids: recent.results.map(row => row.id) }) + '\n')
      }
    } finally { await f.close() }
  }
  const primary = rows.filter(row => ['rare','distributed'].includes(row.kind) && row.lane === 'history' && row.limit === 20)
  const groups = [...new Set(rows.map(row => row.kind))].map(kind => {
    const selected = rows.filter(row => row.kind === kind && row.lane === 'history' && row.limit === 20)
    return { kind, mrr: mean(selected.map(row => row.rr)), interval: familyInterval(selected, 'rr'), observations: selected.length }
  })
  assert.equal(sourceManifest(source).sha256, manifest.source.sha256, 'Production source changed during measurement')
  const summary = { label, split, primary: familyInterval(primary, 'rr'), groups, observations: rows.length, sourceUnchanged: true }
  writeFileSync(path.join(output, label + '-summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(summary))
}

if (process.argv[1] === import.meta.filename) await runTermDiscrimination(path.resolve(process.argv[2]), path.resolve(process.argv[3]), process.argv[4], process.argv[5] ?? 'explore')
