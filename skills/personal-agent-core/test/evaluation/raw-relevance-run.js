/** Fixed raw-source ranking and snippet probes; answer labels stay outside searchable records. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { mean, familyInterval } from './score.js'

const terms = {
  explore: [['invoice','rounding'],['运费','规则'],['export','charset'],['字幕','颜色'],['cache','expiry'],['报价','折扣'],['account','timezone'],['音轨','采样'],['booking','refund'],['合同','日期'],['report','delimiter'],['结算','币种']],
  confirm: [['billing','precision'],['发票','税额'],['upload','checksum'],['视频','编码'],['token','retention'],['配送','时效'],['meeting','locale'],['文字','换行'],['shipment','cancellation'],['付款','期限'],['archive','format'],['采购','汇率']],
}
export function rawRelevanceCorpus(split = 'explore') {
  const families = [], cases = []
  for (const [index, words] of terms[split].entries()) {
    const familyId = `raw-${split}-${index}`, family = { id: familyId, sessions: [], sessionTasks: [], memories: [] }
    for (const kind of ['phrase','locality','distance','snippet','uniform','recent']) {
      const id = familyId + '-' + kind, query = words.join(' '), token = `RULE_${split}_${index}`, count = kind === 'snippet' ? 1 : 26
      const messages = Array.from({ length: count }, (_, i) => {
        const correct = i === 0
        const body = kind === 'phrase' || kind === 'recent' ? correct ? `${query}: ${token} is the adopted rule.` : `${words[1]} was mentioned. ${'background '.repeat(40)}${words[0]} needs review.`
          : kind === 'locality' ? correct ? `${words[0]}, ${words[1]}: ${token} is the adopted rule.` : `${words[0]} ${'background '.repeat(40)} ${words[1]}.`
            : kind === 'distance' ? correct ? `${words[0]}, ${words[1]}: ${token} is the adopted rule.` : `${words[0]} / several pending reference notes / ${words[1]}.`
              : kind === 'snippet' ? `${words[0]}, ${words[1]}: initial background only. ${'Unrelated notes. '.repeat(40)}${query}: ${token} is the adopted rule.`
                : `${query}: stable same-grade reference ${i}.`
        return { id: id + '-m' + String(i).padStart(2, '0'), text: body, role: i % 2 ? 'assistant' : 'user',
          ownership: ['unprocessed','unresolved','no-task'][i % 3], createdAt: correct ? '2026-08-01T00:00:00Z' : '2026-10-01T00:00:00Z' }
      })
      family.sessions.push({ id: id + '-session', title: 'Source journal', projectId: id, sourceSystem: index % 2 ? 'codex' : 'dsh', messages })
      cases.push({ id, familyId, kind, query, projectId: id, target: messages[0].id, token,
        sort: kind === 'recent' ? 'recent' : 'relevance' })
    }
    families.push(family)
  }
  return { corpus: { synthetic: true, datasetId: 'r026-raw-relevance-' + split, families }, cases }
}

export function rawLane(value, lane) {
  return lane === 'discover' ? value.coverage.supplementary : lane === 'memory' ? value.experiences : value.supplementary
}

async function run(source, output, label, split, preflight) {
  mkdirSync(output, { recursive: true })
  const data = rawRelevanceCorpus(split)
  if (preflight) data.corpus.families = data.corpus.families.slice(0, 1)
  const cases = data.cases.filter(row => data.corpus.families.some(family => family.id === row.familyId))
  const manifest = { source: sourceManifest(source), datasetSha256: digest(JSON.stringify(data)), label, split, cases,
    repeats: preflight ? 1 : 3, archived: preflight ? [false] : [false,true], limits: preflight ? [1] : [1,10,20,50], lanes: ['history','memory','discover'] }
  writeFileSync(path.join(output, label + '-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  for (const archived of manifest.archived) for (let repeat = 0; repeat < manifest.repeats; repeat++) {
    const f = await createFixture(data.corpus, { source, coldBodies: archived })
    try { for (const item of cases) {
      const base = { query: item.query, projectId: f.maps.projects.get(item.projectId), sort: item.sort }
      const all = await f.service.operate({ action: 'search_history', ...base, limit: 100 })
      const membership = all.supplementary.map(row => row.id).sort()
      for (const limit of manifest.limits) for (const lane of manifest.lanes) {
        const args = { ...base, limit, objective: 'Continue the source journal' }
        const value = lane === 'discover' ? await f.service.readQuery('discover', args) : await f.service.operate({ action: lane === 'history' ? 'search_history' : 'memory_search', ...args })
        const raw = rawLane(value, lane), ids = raw.map(row => row.id), at = ids.indexOf(item.target)
        const target = raw.find(row => row.id === item.target)
        const detail = target ? await f.service.operate({ action: 'memory_get', historyMessageId: target.historyMessageId, projectId: base.projectId }) : null
        assert(!detail || detail.content.includes(item.token) || item.kind === 'uniform')
        appendFileSync(path.join(output, label + '.jsonl'), JSON.stringify({ id: item.id, familyId: item.familyId, kind: item.kind, archived, repeat, limit, lane,
          ids, membership, total: all.supplementaryTotal, rr: at < 0 ? 0 : 1 / (at + 1), recall: Number(at >= 0), snippetAnswer: Number(!!target?.content.includes(item.token)),
          taskIds: (lane === 'discover' ? value.candidates : value.results ?? value.sessionTasks).map(row => row.sessionTaskId ?? row.id),
          page: lane === 'discover' ? value.coverage.lanes.supplementary : lane === 'memory' ? value.historyPage.supplementary : value.supplementaryPage,
          samples: raw.map(row => ({ id: row.id, content: row.content, matchedTerms: row.matchedTerms, missingTerms: row.missingTerms, match: row.match, relevance: row.relevance, preview: row.preview, next: row.next })) }) + '\n')
      }
    } } finally { await f.close() }
  }
  assert.equal(sourceManifest(source).sha256, manifest.source.sha256)
}

function compare(output, label) {
  const read = name => readFileSync(path.join(output, name + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const a = read('control'), b = read(label); assert.equal(a.length, b.length)
  const pairs = b.map((row, i) => {
    const old = a[i]
    for (const key of ['id','archived','repeat','limit','lane','membership','total','taskIds','page']) assert.deepEqual(row[key], old[key])
    if (row.kind === 'uniform' || row.kind === 'recent' && row.lane === 'history') assert.deepEqual(row.ids, old.ids)
    return { ...row, before: old.rr, beforeSnippet: old.snippetAnswer, gain: row.rr - old.rr }
  })
  const rank = pairs.filter(row => ['phrase','locality','distance'].includes(row.kind) && row.limit === 20)
  const snippets = pairs.filter(row => row.kind === 'snippet' && row.limit === 20 && row.lane !== 'discover')
  const gain = familyInterval(rank, 'gain')
  const summary = { pairs: pairs.length, controlMrr: mean(rank.map(row => row.before)), candidateMrr: mean(rank.map(row => row.rr)), gain,
    controlSnippetAnswer: mean(snippets.map(row => row.beforeSnippet)), candidateSnippetAnswer: mean(snippets.map(row => row.snippetAnswer)),
    membershipAndTotalsEqual: true, taskResultsEqual: true, passed: gain.value >= .05 && gain.low > 0,
    limitation: 'Synthetic topic families share templates; intervals describe this ranking test and do not establish general answer quality.' }
  writeFileSync(path.join(output, label + '-summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(summary))
}

if (process.argv[1] === import.meta.filename) {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'compare') compare(path.resolve(args[0]), args[1] ?? 'candidate')
  else await run(path.resolve(args[0]), path.resolve(args[1]), mode === 'preflight' ? 'preflight' : args[2], args[3] ?? 'explore', mode === 'preflight')
}
