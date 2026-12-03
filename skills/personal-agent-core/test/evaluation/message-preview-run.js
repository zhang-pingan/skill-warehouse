/** Paired message-preview probes; gold labels never enter source records or model inputs. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { mean, familyInterval } from './score.js'

const topics = {
  explore: [['reconciliation','note'],['费用币种规则','进度'],['authentication','state'],['字幕配色方案','确认'],['serialization','log'],['货物签收日期','核对'],['transcription','memo'],['报价折扣规则','状态'],['configuration','plan'],['配送计费规则','安排'],['normalization','tag'],['音轨采样策略','说明']],
  confirm: [['authorization','note'],['发票税额规则','进度'],['deduplication','state'],['视频编码方案','确认'],['interpolation','log'],['合同生效日期','核对'],['synchronization','memo'],['运费减免规则','状态'],['pagination','plan'],['结算货币规则','安排'],['tokenization','tag'],['文字换行策略','说明']],
}
export const previewKinds = ['strong','weight','small','repetition','coverage','phrase','uniform','late-phrase']

/** Construct one-task competition without adding answer labels to the searchable text. */
export function messagePreviewCorpus(split = 'explore') {
  const families = [], cases = []
  for (const [index, [theme, qualifier]] of topics[split].entries()) {
    const familyId = `preview-${split}-${index}`, family = { id: familyId, sessions: [], sessionTasks: [], memories: [] }
    for (const kind of previewKinds) {
      const id = `${familyId}-${kind}`, chinese = /\p{Script=Han}/u.test(theme)
      const important = chinese ? qualifier : theme, other = chinese ? theme : qualifier
      const query = kind === 'strong' ? `${chinese ? theme : '费用币种规则'} ${important}` : kind === 'uniform' ? 'alpha bravo' : `${theme} ${qualifier} optional`
      let targetText, noise
      if (kind === 'strong') {
        const phrase = chinese ? theme : '费用币种规则'
        noise = Array.from({ length: phrase.length - 1 }, (_, i) => phrase.slice(i, i + 2)).join(' / ')
        targetText = `${important}: keep the documented setting.`
      } else if (kind === 'coverage') {
        targetText = `${theme}, ${qualifier}: use the recorded setting.`; noise = important
      } else if (kind === 'phrase' || kind === 'late-phrase') {
        targetText = `${query}: use the recorded setting.`
        noise = `${qualifier}, ${theme}, optional: a separate discussion.`
      } else if (kind === 'uniform') {
        targetText = 'alpha: first reference.'; noise = 'bravo: separate reference.'
      } else {
        targetText = `${important}: use the documented setting.`
        noise = kind === 'repetition' ? Array(6).fill(other).join('; ') : `${other}: a separate discussion.`
      }
      const count = kind === 'small' ? 3 : 8
      const messages = Array.from({ length: count }, (_, j) => ({ id: `${id}-m${String(j).padStart(2, '0')}`,
        text: j === (kind === 'uniform' ? 0 : count - 1) ? targetText : `${noise} Reference ${j}.`,
        role: j === count - 1 ? 'user' : j % 2 ? 'assistant' : 'user', createdAt: '2026-10-01T00:00:00Z' }))
      family.sessions.push({ id: id + '-session', title: 'Working notes', projectId: id, sourceSystem: index % 2 ? 'codex' : 'dsh', messages })
      family.sessionTasks.push({ id, sessionId: id + '-session', title: 'Working notes', objective: 'Maintain the documented settings', summary: '', status: 'open', sourceMessageIds: messages.map(row => row.id) })
      const weights = kind === 'uniform' ? [] : [{ term: important.toLowerCase(), weight: 5 }]
      cases.push({ id, familyId, kind, query, queryWeights: kind === 'strong' ? undefined : weights, projectId: id,
        target: messages[kind === 'uniform' ? 0 : count - 1].id, important, expectedText: targetText })
    }
    families.push(family)
  }
  return { corpus: { synthetic: true, datasetId: 'r025-message-previews-' + split, families }, cases }
}

export function taskSignature(records) {
  return records.map(({ matches, preview, ...row }) => row)
}

/** Read the actual search and discovery views, not a copy of the ranking algorithm. */
export async function previewObservation(f, item, lane, limit = 20) {
  const args = { query: item.query, queryWeights: item.queryWeights, projectId: f.maps.projects.get(item.projectId), limit, objective: 'Continue the documented settings' }
  const result = lane === 'discover' ? await f.service.readQuery('discover', args)
    : await f.service.operate({ action: lane === 'history' ? 'search_history' : 'memory_search', ...args })
  const records = lane === 'discover' ? result.candidates : lane === 'history' ? result.results : result.sessionTasks
  const record = records.find(row => (row.sessionTaskId ?? row.id) === item.id)
  assert(record, item.id + ': task missing')
  const matches = record.matches ?? record.matchedEvidence
  const ids = matches.map(hit => f.maps.evidence.get(hit.evidenceId)), rank = ids.indexOf(item.target) + 1
  const { associationCandidateView } = await import(pathToFileURL(path.join(f.source ?? '.', 'lib/execution-info.js')))
  const view = lane === 'discover' ? associationCandidateView(record) : null
  if (view) assert.deepEqual(view.matchedEvidence.map(hit => hit.evidenceId), matches.map(hit => hit.evidenceId))
  for (const hit of matches) {
    const original = await f.service.operate({ action: 'memory_get', sessionTaskId: item.id, evidenceId: hit.evidenceId, contextLimit: 0 })
    assert.equal(original.content, f.data.corpus.families.flatMap(row => row.sessions).flatMap(row => row.messages).find(row => row.id === f.maps.evidence.get(hit.evidenceId)).text)
  }
  const canonical = value => JSON.parse([...f.maps.projects].reduce((text, [alias, id]) => text.replaceAll(id, alias), JSON.stringify(value).replaceAll(f.root, '<fixture>')))
  return { ids, rr: rank ? 1 / rank : 0, recall: Number(rank > 0), shown: matches.length, taskSignature: canonical(taskSignature(records)),
    matchCount: record.matchCount ?? record.preview?.matchingMessages, view, matches,
    supplementary: lane === 'discover' ? result.coverage?.supplementary : result.supplementary ?? result.experiences }
}

async function run(source, output, label, split, preflight = false) {
  mkdirSync(output, { recursive: true })
  const data = messagePreviewCorpus(split)
  const cases = preflight ? data.cases.filter(row => row.familyId === data.cases[0].familyId) : data.cases
  if (preflight) data.corpus.families = data.corpus.families.slice(0, 1)
  const manifest = { label, source: sourceManifest(source), datasetSha256: digest(JSON.stringify(data)), split, cases,
    repeats: preflight ? 1 : 3, archived: preflight ? [false] : [false, true], limits: preflight ? [20] : [1, 10, 20, 50], lanes: ['history', 'memory', 'discover'] }
  writeFileSync(path.join(output, label + '-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  for (const archived of manifest.archived) for (let repeat = 0; repeat < manifest.repeats; repeat++) {
    const f = await createFixture(data.corpus, { source, coldBodies: archived }); Object.assign(f, { source, data })
    try {
      for (const item of cases) for (const limit of manifest.limits) for (const lane of manifest.lanes) {
        const value = await previewObservation(f, item, lane, limit)
        appendFileSync(path.join(output, label + '.jsonl'), JSON.stringify({ id: item.id, familyId: item.familyId, kind: item.kind, archived, repeat, limit, lane, ...value }) + '\n')
      }
    } finally { await f.close() }
  }
  assert.equal(sourceManifest(source).sha256, manifest.source.sha256)
}

function compare(output, label = 'candidate') {
  const read = name => readFileSync(path.join(output, name + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const a = read('control'), b = read(label); assert.equal(a.length, b.length)
  const pairs = b.map((row, i) => {
    const old = a[i]
    for (const key of ['id', 'archived', 'repeat', 'limit', 'lane', 'matchCount']) assert.deepEqual(old[key], row[key])
    const omit = records => records.map(({ matchedEvidence, preview, ...r }) => r)
    assert.deepEqual(omit(old.taskSignature), omit(row.taskSignature))
    assert.deepEqual(old.supplementary, row.supplementary)
    if (['coverage', 'phrase', 'uniform'].includes(row.kind)) assert(row.rr >= old.rr, row.id + ' ' + row.lane)
    return { ...row, beforeRr: old.rr, beforeRecall: old.recall, gain: row.rr - old.rr }
  })
  const primary = pairs.filter(row => ['strong', 'weight', 'small', 'repetition', 'late-phrase'].includes(row.kind) && row.limit === 20)
  const gain = familyInterval(primary, 'gain')
  const groups = Object.fromEntries(previewKinds.map(kind => [kind, Object.fromEntries(['history','memory','discover'].map(lane => {
    const selected = pairs.filter(row => row.kind === kind && row.lane === lane && row.limit === 20)
    return [lane, { controlMrr: mean(selected.map(row => row.beforeRr)), candidateMrr: mean(selected.map(row => row.rr)),
      controlRecall5: mean(selected.map(row => row.beforeRecall)), candidateRecall5: mean(selected.map(row => row.recall)) }]
  }))]))
  const summary = { pairs: pairs.length, label, groups, controlMrr: mean(primary.map(row => row.beforeRr)), candidateMrr: mean(primary.map(row => row.rr)), gain,
    taskSignaturesEqual: true, supplementaryEqual: true, passed: gain.value >= 0.05 && gain.low > 0,
    limitation: 'Synthetic source families share templates; bootstrap intervals are descriptive, not population or end-to-end quality guarantees.' }
  writeFileSync(path.join(output, label + '-summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(summary))
}

if (process.argv[1] === import.meta.filename) {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'compare') compare(path.resolve(args[0]), args[1])
  else await run(path.resolve(args[0]), path.resolve(args[1]), mode === 'preflight' ? 'preflight' : args[2], args[3] ?? 'explore', mode === 'preflight')
}
