/** Paired, synthetic R-021 measurements with frozen queries and evidence-backed memories. */
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { familyInterval, mean } from './score.js'

export function memoryRecallCorpus(families = 16) {
  const cases = []
  const corpus = { datasetId: 'r021-memory-recall-v1', synthetic: true, families: [] }
  for (let index = 0; index < families; index++) {
    const id = 'recall-' + index
    const sessionId = id + '-session'
    const messages = [], memories = [], sessionTasks = []
    const add = (key, content, quote = content, status = 'user-stated', task = null) => {
      const messageId = id + '-' + key
      messages.push({ id: messageId, text: quote, role: 'user', createdAt: '2026-10-01T00:00:00Z' })
      memories.push({ id: messageId, text: content, status, sessionTaskId: task,
        evidence: [{ messageId, quote }] })
      return messageId
    }
    const phrase = add('phrase', 'Invoice rounding uses half-even.', undefined, 'candidate')
    for (let j = 0; j < 25; j++) add('noise-' + j, 'Invoice ' + 'archived records '.repeat(5 + j) + 'rounding was discussed.')
    const weak = add('weak', '退款需要审批，规则另行说明。')
    const topic = add('topic', '退款规则采用原路退回。')
    const task = id + '-task'
    const linked = add('linked', 'Use UTF-8 by default.', 'export charset: use UTF-8 by default.', 'user-stated', task)
    const other = add('other', 'Run full tests before releases.', undefined, 'confirmed', task)
    sessionTasks.push({ id: task, sessionId, title: 'export charset', objective: 'Maintain CSV settings', summary: 'Export defaults', status: 'open', sourceMessageIds: [linked, other] })
    corpus.families.push({ id, projectId: id, sessions: [{ id: sessionId, title: id, sourceSystem: index % 2 ? 'codex' : 'dsh', messages }], sessionTasks, memories })
    for (const [kind, query, target, includeCandidates, includeHistory] of [
      ['sorting', 'invoice rounding', phrase, true, false],
      ['admission', '退款规则 审批条件', weak, false, false],
      ['topic', '帮我查一下退款规则', topic, false, false],
      ['linked', 'export charset', linked, false, true],
    ]) cases.push({ id: id + '-' + kind, familyId: id, kind, query, target, includeCandidates, includeHistory })
  }
  return { corpus, cases }
}

function confirmationCorpus() {
  const data = memoryRecallCorpus(8)
  const topics = [
    ['booking', 'precision', '付款', '签字', '条款', 'upload protocol'],
    ['parcel', 'insurance', '退货', '确认', '流程', 'archive format'],
    ['catalog', 'indexing', '结算', '复核', '政策', 'image encoding'],
    ['sensor', 'calibration', '开票', '授权', '规范', 'document charset'],
    ['backup', 'rotation', '采购', '审查', '指引', 'download protocol'],
    ['report', 'pagination', '报销', '签批', '条款', 'stream encoding'],
    ['access', 'renewal', '支付', '复审', '流程', 'table charset'],
    ['ticket', 'priority', '核销', '同意', '政策', 'media format'],
  ]
  for (let index = 0; index < data.corpus.families.length; index++) {
    const [first, second, chinese, approval, rule, linked] = topics[index]
    const replace = value => value.replace(/invoice/giu, first).replace(/rounding/giu, second)
      .replaceAll('退款', chinese).replaceAll('审批', approval).replaceAll('规则', rule).replaceAll('export charset', linked)
    data.corpus.families[index] = JSON.parse(replace(JSON.stringify(data.corpus.families[index])))
    for (const item of data.cases.filter(row => row.familyId === 'recall-' + index)) item.query = replace(item.query)
  }
  data.corpus.datasetId = 'r021-memory-recall-confirmation-v1'
  return data
}

async function run(source, output, stage) {
  mkdirSync(output, { recursive: true })
  const data = stage.startsWith('confirmation') ? confirmationCorpus() : memoryRecallCorpus()
  writeFileSync(path.join(output, stage + '-manifest.json'), JSON.stringify({ stage, source: sourceManifest(source),
    datasetSha256: digest(JSON.stringify(data)), protocol: { repeats: 3, coldBodies: [false, true], limit: 20, metrics: 'Recall@20 and reciprocal rank; rank beyond 20 counted as zero.' },
    cases: data.cases }, null, 2) + '\n', { flag: 'wx' })
  const rows = []
  for (const coldBodies of [false, true]) for (let repeat = 0; repeat < 3; repeat++) {
    const f = await createFixture(data.corpus, { source, coldBodies })
    try {
      for (const record of f.service.database.db.prepare("SELECT memory_id,content FROM memory_records").all()) {
        f.service.database.db.prepare('UPDATE memory_records SET recorded_at=? WHERE memory_id=?').run(/uses half-even[.]/u.test(record.content) ? '2026-08-01T00:00:00Z' : '2026-10-01T00:00:00Z', record.memory_id)
      }
      for (const item of data.cases) {
        const start = performance.now()
        const response = await f.service.readQuery('search', { query: item.query, projectId: f.maps.projects.get(item.familyId), includeCandidates: item.includeCandidates,
          includeHistory: item.includeHistory, limit: 20 })
        const ids = response.memories.map(record => record.id)
        const found = ids.indexOf(f.maps.memories.get(item.target))
        const row = { stage, familyId: item.familyId, kind: item.kind, coldBodies, repeat, ms: performance.now() - start,
          recall: Number(found >= 0), rr: found < 0 ? 0 : 1 / (found + 1), rank: found < 0 ? null : found + 1,
          returned: ids.length, minimalRank: item.kind === 'linked' ? [...response.memories].sort((a, b) =>
            (b.matchedTerms?.length ?? 0) - (a.matchedTerms?.length ?? 0) || (a.association?.historyRank ?? Infinity) - (b.association?.historyRank ?? Infinity)
            || b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id)).findIndex(row => row.id === f.maps.memories.get(item.target)) + 1 : null, response }
        rows.push(row)
        appendFileSync(path.join(output, stage + '.jsonl'), JSON.stringify(row) + '\n')
      }
    } finally { await f.close() }
  }
  const summary = Object.fromEntries(['sorting', 'admission', 'topic', 'linked'].map(kind => {
    const group = rows.filter(row => row.kind === kind)
    return [kind, { recall: mean(group.map(row => row.recall)), mrr: mean(group.map(row => row.rr)),
      interval: familyInterval(group, 'recall'), rows: group.length }]
  }))
  writeFileSync(path.join(output, stage + '-summary.json'), JSON.stringify(summary, null, 2) + '\n')
  console.log(JSON.stringify({ stage, summary }))
}
if (process.argv[1] === import.meta.filename) await run(...process.argv.slice(2))
