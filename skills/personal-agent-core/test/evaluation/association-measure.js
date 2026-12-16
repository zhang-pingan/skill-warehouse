/** Paired character measurements on identical SQLite rows, separately from any model run. */
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { TOOL } from '../../index.js'
import { associationCandidateView } from '../../lib/execution-info.js'
import { allocateAssociationInput } from '../../lib/association-budget.js'
import { minimumAssociationOutput } from '../../lib/task-association.js'
import { createFixture, defaultSource, digest, loadJson, sourceManifest } from './fixture.js'
import { requestFor, protocol } from './run.js'
import { mean, quantile } from './score.js'
import { stressFixture, stressMessage } from './association-samples.js'

const [control, output, reviewed] = process.argv.slice(2).map(file => path.resolve(file))
const { TOOL: before } = await import(pathToFileURL(path.join(control, 'index.js')))
const { associationCandidateView: oldView } = await import(pathToFileURL(path.join(control, 'lib/execution-info.js')))
const previous = reviewed && {
  tool: (await import(pathToFileURL(path.join(reviewed, 'index.js')))).TOOL,
  view: (await import(pathToFileURL(path.join(reviewed, 'lib/execution-info.js')))).associationCandidateView,
  allocate: (await import(pathToFileURL(path.join(reviewed, 'lib/association-budget.js')))).allocateAssociationInput,
  minimum: (await import(pathToFileURL(path.join(reviewed, 'lib/task-association.js')))).minimumAssociationOutput,
}
const corpus = loadJson('corpus.json')
corpus.families = corpus.families.filter(f => protocol.splits.includes(f.split))
const cases = loadJson('cases.json').cases.filter(c => c.split === 'explore' && ['search', 'route'].includes(c.kind))
const rows = []
const length = item => JSON.stringify(item).length
const record = row => {
  rows.push(row)
  appendFileSync(path.join(output, 'rows.jsonl'), JSON.stringify(row) + '\n')
}
const save = (file, value) => writeFileSync(path.join(output, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
mkdirSync(output)
const limits = [48000, 100000]
save('manifest.json', { reviewed: reviewed && sourceManifest(reviewed), control: sourceManifest(control), candidate: sourceManifest(defaultSource), limits, outputLimit: 12000,
  node: process.version, sqlite: process.versions.sqlite, cases: cases.map(c => c.id), corpus: digest(JSON.stringify(corpus)),
  hashes: Object.fromEntries(['cases.json', 'association-samples.js', 'association-measure.js', 'fixture.js', 'score.js'].map(file =>
    [file, digest(readFileSync(path.join(import.meta.dirname, file)))])),
  scope: 'One shared production discovery/service result per pair. UTF-16, no model. Time includes search and render or discovery and association input generation. Alternating rendering order. Optional reviewed source runs independent discovery and allocation, 12 alternating allocations per version for stress.' })

function toolPair(id, args, result, readMs) {
  const saved = structuredClone(result)
  const row = { id, kind: args.action, readMs }
  for (const [key, tool] of (rows.length % 2 ? [['after', TOOL], ['before', before]] : [['before', before], ['after', TOOL]])) {
    const start = performance.now()
    const text = tool.output.render(args, result)[0].text
    row[key + 'Ms'] = readMs + performance.now() - start
    row[key] = text.length
  }
  if (reviewed) {
    const text = TOOL.output.render(args, result)[0].text
    assert.equal(previous.tool.output.render(args, result)[0].text, text)
    row.reviewed = text.length
  }
  assert.deepEqual(saved, structuredClone(result))
  const rendered = JSON.parse(TOOL.output.render(args, result)[0].text)
  if (args.action === 'search_history') {
    assert.deepEqual(result.records, result.results)
    const { records, ...single } = result
    row.single = length(single)
    assert(!Object.hasOwn(rendered, 'records'))
  }
  if (args.action !== 'memory_get') {
    const lane = args.action === 'search_history' ? 'results' : 'sessionTasks'
    const projected = structuredClone(rendered)
    for (const [i, task] of projected[lane].entries()) {
      const original = result[lane][i]
      assert.equal(task.id, original.id)
      if (!original.relevance) continue
      const { relevance, match, matchedTerms } = task
      const restore = (obj, key, count) => { if (!Object.hasOwn(obj, key)) obj[key] = count }
      restore(task, 'score', matchedTerms.length)
      restore(relevance, 'full', matchedTerms.length)
      restore(relevance, 'supplemental', match.supplementalNames.length)
      restore(relevance, 'metadata', new Set(['title', 'goal', 'summary'].flatMap(k => match.fields[k] ?? [])).size)
    }
    row.withCounts = length(projected)
    for (const [i, task] of projected[lane].entries()) {
      const original = result[lane][i]
      if (!original.relevance) continue
      task.relevance.weak = original.relevance.weak
      if (task.relevance.local) task.relevance.local.width = original.relevance.local.width
    }
    row.withRankDetails = length(projected)
    assert.deepEqual(projected[lane], JSON.parse(JSON.stringify(result[lane])))
  }
  record(row)
}

function evidenceStats(f, data, position) {
  const seen = new Set()
  let hits = 0, authentic = 0
  for (const row of data.candidates) for (const hit of row.matchedEvidence ?? []) {
    const message = f.maps.evidence.get(hit.evidenceId)
    assert.equal('history-' + message.slice(0, -2), row.candidateId)
    const term = f.request.query.split(' ')[Number(message.at(-1))]
    const source = stressMessage(term, position)
    assert.equal(hit.truncated, source.length > 240)
    seen.add(hit.evidenceId)
    if (hit.snippet && source.includes(hit.snippet)) authentic++
    if (hit.snippet?.includes(term)) hits++
  }
  assert.equal(seen.size, 150)
  return { hits, authentic, ids: seen.size }
}

async function measureAssociation(f, id, request, kind, prior, priorRequest, position) {
  const started = performance.now()
  const discovery = await f.service.readQuery('discover', { ...request, includeNamedAlternatives: true })
  const { candidates, namedAlternatives } = discovery
  const readMs = performance.now() - started
  const input = views => ({ objective: request.objective, projectId: request.projectId ?? null, candidates: views, ...(namedAlternatives ? { namedAlternatives } : {}) })
  const t = performance.now()
  const old = input(candidates.map(oldView))
  const originalLength = length(old), beforeMs = performance.now() - t + readMs
  const identity = structuredClone(old)
  for (const row of identity.candidates) for (const key of ['taskId', 'sessionTaskId']) if (!row[key] || row[key] === row.candidateId) delete row[key]
  const clean = structuredClone(identity)
  for (const row of clean.candidates) for (const [key, value] of Object.entries(row)) {
    if (value == null || value === '' || typeof value === 'object' && !Object.keys(value).length) delete row[key]
  }
  const base = input(candidates.map(associationCandidateView))
  for (const [i, row] of clean.candidates.entries()) {
    const { objectiveSimilarity, relevance, ...rest } = row
    assert.deepEqual(base.candidates[i], { ...rest, ...(candidates[i].namedByObjective ? { namedByObjective: true } : {}), ...(relevance?.expression ? { relevance: { expression: relevance.expression } } : {}) })
  }
  let reviewedBase, page
  if (prior) {
    page = await prior.service.readQuery('discover', { ...priorRequest, includeNamedAlternatives: true })
    assert.deepEqual(page.namedAlternatives, namedAlternatives)
    const keys = rows => rows.map(r => [r.candidateId, r.sessionTaskId, r.taskId, r.sessionId, r.matchedEvidence?.map(m => m.evidenceId)])
    assert.deepEqual(keys(page.candidates), keys(candidates))
    reviewedBase = { ...input(page.candidates.map(previous.view)), projectId: priorRequest.projectId ?? null }
  }
  for (const limit of limits) {
    const start = performance.now()
    const data = allocateAssociationInput(input(candidates.map(associationCandidateView)), limit, discovery)
    const after = length(data), afterMs = performance.now() - start + readMs
    const minimum = minimumAssociationOutput(data)
    assert.deepEqual(data.candidates.map(x => x.candidateId), old.candidates.map(x => x.candidateId))
    assert.equal(data.objective, old.objective)
    if (length(base) <= limit) assert.deepEqual(data, base)
    const history = data.candidates.filter(x => x.matchedEvidence)
    const paired = {}
    if (prior) {
      const durations = [[],[]]
      const allocations = []
      for (let i = 0; i < (position ? 12 : 1); i++) for (const version of i % 2 ? [1,0] : [0,1]) {
        const start = performance.now()
        allocations[version] = version ? allocateAssociationInput(base, limit, discovery) : previous.allocate(reviewedBase, limit, page)
        durations[version].push(performance.now() - start)
      }
      const [priorData, current] = allocations
      assert.deepEqual(current, data)
      assert.deepEqual(priorData.candidates.map(r => r.candidateId), current.candidates.map(r => r.candidateId))
      Object.assign(paired, { reviewed: length(priorData), reviewedFull: length(reviewedBase), reviewedMin: previous.minimum(priorData),
        reviewedMs: mean(durations[0]), allocationMs: mean(durations[1]), allocationTimes: durations,
        reviewedExceeded: length(priorData) > limit, reviewedImpossible: previous.minimum(priorData) > 12000 })
      if (position) {
        paired.reviewedEvidence = evidenceStats(prior, priorData, position)
        paired.evidence = evidenceStats(f, data, position)
        assert.deepEqual(paired.evidence, { hits: 150, authentic: 150, ids: 150 })
      }
    }
    if (position) {
      assert.equal(history.length, 50)
      assert(history.every(x => x.summary && x.matchedEvidence.length === 3 && x.matchedEvidence[0].snippet))
    }
    record({ kind, id, limit, ...paired, count: candidates.length, fallback: candidates.filter(x => x.isFallback).length,
      before: originalLength, identity: length(identity), clean: length(clean), compact: length(base), after,
      beforeInputExceeded: originalLength > limit, afterInputExceeded: after > limit, minimumOutput: minimum,
      outputImpossible: minimum > 12000, clipped: data.candidates.filter(x => x.budget).length,
      summaryAndFirst: history.filter(x => x.summary && x.matchedEvidence[0].snippet).length, readMs, beforeMs, afterMs })
  }
}
const f = await createFixture(corpus)
const prior = reviewed && await createFixture(corpus, { source: reviewed })
try {
  save('counts.json', f.counts)
  for (const c of cases) {
    const request = requestFor(c, f)
    if (c.kind === 'route') await measureAssociation(f, c.id, { ...request, objective: c.query }, 'route', prior, prior && { ...requestFor(c, prior), objective: c.query })
    else for (const action of ['search_history', 'memory_search']) {
      const args = { action, ...request }
      const start = performance.now()
      const value = await f.service.operate(args)
      toolPair(c.id, args, value, performance.now() - start)
    }
  }
  for (const sessionTaskId of f.maps.tasks.keys()) {
    const args = { action: 'memory_get', sessionTaskId }
    const start = performance.now()
    const value = await f.service.operate(args)
    toolPair(sessionTaskId, args, value, performance.now() - start)
  }
} finally { await f.close(); await prior?.close() }
for (const [size,ledger,position] of [[120,0,'start'],[120,50,'start'],[600,0,'start'],[600,50,'start'],[600,0,'late'],[600,0,'beyond']]) {
  const f = await stressFixture(size, ledger, defaultSource, position)
  const prior = reviewed && await stressFixture(size, ledger, reviewed, position)
  try { await measureAssociation(f, 'history50-ledger' + ledger + '-summary' + size, f.request,
    position === 'start' ? 'stress' : position, prior, prior?.request, position) }
  finally { await f.close(); await prior?.close() }
}
const summary = {}
for (const [key, group] of Object.entries(Object.groupBy(rows, r => r.kind + (r.limit ?? '')))) {
  const stats = field => {
    const list = group.map(r => r[field])
    return { total: list.reduce((a, b) => a + b, 0), mean: mean(list), p50: quantile(list, .5), p95: quantile(list, .95), max: Math.max(...list) }
  }
  const target = summary[key] = { n: group.length, ...Object.fromEntries(Object.keys(group[0]).filter(k => !['limit'].includes(k)
    && typeof group[0][k] === 'number').map(k => [k, stats(k)])) }
  if (group[0].limit) for (const field of ['beforeInputExceeded','afterInputExceeded','outputImpossible']) target[field] = group.filter(r => r[field]).length / group.length
  console.log(key, target.before.total, target.after.total, target.beforeInputExceeded, target.afterInputExceeded)
}
save('summary.json', summary)
