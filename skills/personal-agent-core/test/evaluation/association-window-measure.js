/** Paired discovery, preview and budget measurements. No model, external records or workers for execution. */
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { serialize } from 'node:v8'
import { createFixture, defaultSource, digest, sourceManifest } from './fixture.js'
import { stressFixture, stressMessage, windowCases, windowCorpus } from './association-samples.js'
import { mean, quantile } from './score.js'

const [prior, output] = process.argv.slice(2).map(value => path.resolve(value))
mkdirSync(output)
const save = (file, value) => writeFileSync(path.join(output, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const length = data => JSON.stringify(data).length
const versions = { control: prior, candidate: defaultSource }
const limits = [48000,100000], repeats = 12
const scenarios = {
  ...windowCases,
  quotes: { ...windowCases.complement, objective: '继续“月末交易核算 12”，将“USD”换算为“CNY”' },
  mixed: { query: '请帮我查询 发票 退款 退费申请', objective: '继续“汇率核算”', names: ['汇率核算'],
    queryWeights: [{ term: '退款', weight: 4 }], messages: ['发票 退款' + '乙'.repeat(320), '丙'.repeat(320) + '汇率核算',
      '甲'.repeat(300) + '退费', '丁'.repeat(330) + '申请', '甲'.repeat(260) + '查询'] },
  start: { position: 'start' }, mixedLedger: { position: 'start', ledger: 50 },
  late: { position: 'late' }, beyond: { position: 'beyond' },
}
const sources = Object.fromEntries(Object.entries(versions).map(([name, source]) => [name, sourceManifest(source)]))
save('manifest.json', { sources, limits, repeats, outputLimit: 12000, scenarios, node: process.version,
  script: digest(readFileSync(import.meta.filename)), samples: digest(readFileSync(path.join(import.meta.dirname, 'association-samples.js'))),
  scope: 'Alternating AB/BA after warmup. Discovery includes SQLite, preview and thread transfer. Preview measured separately from prepared original messages and matches. CPU time is process-wide. Transfer bytes are a V8 serialization estimate.' })
const results = []
const load = (source, file) => import(pathToFileURL(path.join(source, 'lib', file + '.js')))

async function setup(source, scenario, name) {
  const { position, ledger, messages, query, objective, queryWeights } = scenario
  const f = position ? await stressFixture(600, ledger ?? 0, source, position) : await createFixture(windowCorpus(messages), { source })
  const request = { ...(f.request ?? { query, objective, queryWeights }), includeNamedAlternatives: true }
  const fts = await load(source, 'fts')
  const search = fts.compileHistorySearch(request.query, name === 'supplemental' ? ['汇率'] : scenario.names, queryWeights)
  const { associationCandidateView } = await load(source, 'execution-info')
  const { allocateAssociationInput } = await load(source, 'association-budget')
  const { minimumAssociationOutput } = await load(source, 'task-association')
  const discovery = () => f.service.readQuery('discover', request)
  const page = await discovery()
  const input = { objective: request.objective, projectId: request.projectId ?? null, candidates: page.candidates.map(associationCandidateView) }
  const evidence = new Map()
  const terms = new Set([...search.fullTerms, ...search.supplemental, ...search.fragments.keys()])
  const kind = term => search.fullTerms.includes(term) ? 'full' : search.supplemental.includes(term) ? 'name' : search.topics.includes(term) ? 'topic' : 'fragment'
  const tasks = input.candidates.filter(row => row.matchedEvidence)
  const originals = tasks.map(row => row.matchedEvidence.map(({ evidenceId, snippet, truncated }) => {
    const id = f.maps.evidence.get(evidenceId)
    const i = Number(id.split('-').at(-1))
    const owner = position ? 'history-' + id.slice(0,-2) : 'h' + id.split('-')[1]
    assert.equal(owner, row.candidateId)
    const text = position ? stressMessage(request.query.split(' ')[i], position) : messages[i]
    const hit = { rowid: evidenceId, text, matchedTerms: search.match(text), snippet, owner }
    assert.equal(truncated, text.length > 240)
    assert(!evidence.has(evidenceId))
    evidence.set(evidenceId, hit)
    return hit
  }))
  const weights = search.queryWeights && new Map(search.queryWeights.map(({term, weight}) => [term, weight]))
  const policy = fts.associationTerms?.(search.fullTerms, search.supplemental, search.topics, search.fragments.keys(), weights)
  function preview(verify = false) {
    for (const hits of originals) {
      const visible = new Set()
      for (const hit of hits) {
        const snippet = policy ? fts.associationPreview(hit, policy, visible, null)
          : fts.associationPreview(hit.text, hit.matchedTerms.filter(t => search.fullTerms.includes(t)), hit.matchedTerms)
        if (verify) assert.equal(snippet, hit.snippet)
        const shown = new Set(policy && snippet === hit.text ? hit.matchedTerms : search.match(snippet))
        if (policy) for (const term of hit.matchedTerms) if (shown.has(term)) visible.add(term)
      }
    }
  }
  preview(true)
  function metrics(data) {
    const counts = Object.fromEntries([...terms].map(term => [term, { kind: kind(term), possible: 0, tasks: 0, snippets: 0 }]))
    const observations = []
    let complete = 0, full = 0, authentic = 0, withHit = 0, duplicate = 0, shown = 0
    for (const row of data.candidates) {
      if (!row.matchedEvidence) continue
      const expected = new Set(), seen = new Set()
      for (const { evidenceId, snippet, truncated } of row.matchedEvidence) {
        const hit = evidence.get(evidenceId)
        assert.equal(hit.owner, row.candidateId)
        for (const term of hit.matchedTerms) expected.add(term)
        assert.equal(truncated, hit.text.length > 240)
        if (snippet) {
          assert(snippet.isWellFormed() && hit.text.includes(snippet))
          authentic++
        }
        const actual = (search.match(snippet) ?? []).filter(term => hit.matchedTerms.includes(term))
        if (actual.length) withHit++
        for (const term of actual) {
          counts[term].snippets++
          shown++
          if (seen.has(term)) duplicate++
          seen.add(term)
        }
        observations.push({ id: row.candidateId, evidenceId, snippet, actual })
      }
      for (const term of expected) counts[term].possible++
      for (const term of seen) counts[term].tasks++
      if (expected.isSubsetOf(seen)) complete++
      if (search.fullTerms.every(term => seen.has(term))) full++
    }
    return { chars: length(data), min: minimumAssociationOutput(data), counts, full, complete, authentic, withHit, shown, duplicate,
      named: data.candidates.filter(c => c.namedByObjective).length, observations }
  }
  const keys = page => page.candidates.map(c => [c.candidateId,c.sessionTaskId,c.sessionId,c.matchedEvidence?.map(hit => hit.evidenceId),
    c.preview?.matchingMessages,c.relevance,c.match,c.entry])
  const identity = keys(page)
  const allocate = limit => allocateAssociationInput(input, limit, page)
  const data = Object.fromEntries(limits.map(limit => [limit, allocate(limit)]))
  for (const limit of limits) {
    assert.deepEqual(data[limit].candidates.map(c => [c.candidateId,c.matchedEvidence?.map(hit => hit.evidenceId)]), identity.map(ids => [ids[0],ids[3]]))
    assert(length(data[limit]) <= limit && minimumAssociationOutput(data[limit]) <= 12000)
    if (length(input) <= limit) assert.deepEqual(data[limit], input)
  }
  const times = { discovery: [], preview: [], allocate48000: [], allocate100000: [] }
  async function measure() {
    for (const [phase, run] of Object.entries({ discovery, preview, allocate48000: () => allocate(48000), allocate100000: () => allocate(100000) })) {
      const start = performance.now(), cpu = process.cpuUsage()
      const value = await run()
      const cost = process.cpuUsage(cpu)
      times[phase].push({ ms: performance.now() - start, cpuMs: (cost.user + cost.system) / 1000 })
      if (phase === 'discovery') assert.deepEqual(keys(value), identity)
      else if (phase.startsWith('allocate')) assert.deepEqual(value, data[phase.slice(8)])
    }
  }
  function report(version) {
    const stats = Object.fromEntries(Object.entries(times).map(([phase, rows]) => [phase, {
      meanMs: mean(rows.map(r => r.ms)), p50: quantile(rows.map(r => r.ms), .5), p95: quantile(rows.map(r => r.ms), .95),
      meanCpu: mean(rows.map(r => r.cpuMs)) }]))
    const full = metrics(input)
    const transfer = serialize(page).length
    for (const limit of limits) {
      const record = metrics(data[limit])
      record.omitted = evidence.size - record.authentic
      assert.equal(record.omitted, data[limit].candidates.reduce((n, row) => n + (row.budget?.omitted ?? 0), 0))
      if (name === 'mixed' && limit === 48000) {
        assert.equal(record.counts['发票'].tasks, 50)
        assert.equal(record.counts['退款'].tasks, 50)
        assert.equal(record.authentic + record.omitted, 250)
      } else {
        assert.equal(record.authentic, evidence.size)
        if (version === 'candidate') assert.equal(record.complete, 50)
      }
      appendFileSync(path.join(output, 'rows.jsonl'), JSON.stringify({ name, version, limit, identity, full, final: record, transfer, times }) + '\n')
      const { observations, ...rest } = record
      results.push({ name, version, limit, candidates: identity.length, identity: digest(JSON.stringify(identity)), transfer,
        fullChars: full.chars, fullComplete: full.complete, ...rest, stats })
    }
  }
  return { measure, report, identity, close: f.close }
}

for (const [name, scenario] of Object.entries(scenarios)) {
  const a = await setup(versions.control, scenario, name)
  const b = await setup(versions.candidate, scenario, name)
  try {
    assert.deepEqual(a.identity,b.identity)
    for (let i = 0; i < repeats; i++) for (const sample of i % 2 ? [b,a] : [a,b]) await sample.measure()
    a.report('control')
    b.report('candidate')
    console.log(name, 'paired')
  } finally { await a.close(); await b.close() }
}
save('summary.json', results)
