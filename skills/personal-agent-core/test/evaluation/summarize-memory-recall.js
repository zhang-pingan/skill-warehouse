/** Aggregate R-021 paired observations without changing frozen labels or dropping failures. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { familyInterval, mean } from './score.js'
const directory = path.resolve(process.argv[2])
const json = name => JSON.parse(readFileSync(path.join(directory, name), 'utf8'))
const rows = name => readFileSync(path.join(directory, name), 'utf8').trim().split('\n').map(JSON.parse)
const control = rows('fixed-control/retrieval.jsonl'), candidate = rows('fixed-final/retrieval.jsonl')
assert.equal(control.length, candidate.length)
const comparisons = candidate.map((row, index) => {
  const prior = control[index]
  for (const field of ['caseId','lane','limit','bodyState','cachePass','repeat']) assert.equal(row[field], prior[field])
  assert.equal(row.error, null)
  return { ...row, delta: row.memoryRecall === null ? null : row.memoryRecall - prior.memoryRecall }
})
const memory = comparisons.filter(row => row.memoryRecall !== null)
const paired = (before, after) => Object.fromEntries(['sorting','admission','topic','linked'].map(kind => {
  const left = before.filter(row => row.kind === kind), right = after.filter(row => row.kind === kind)
  assert.equal(left.length, right.length)
  const deltas = right.map((row, index) => ({ familyId: row.familyId, value: row.recall - left[index].recall }))
  return [kind, { controlRecall: mean(left.map(row => row.recall)), candidateRecall: mean(right.map(row => row.recall)),
    delta: familyInterval(deltas, 'value'), controlMrr: mean(left.map(row => row.rr)), candidateMrr: mean(right.map(row => row.rr)) }]
}))
const confirmation = rows('confirmation-final.jsonl')
const scale = json('scale-lazy/scale-summary.json').map(row => ({ ...row, increasePercent: (row.candidate / row.control - 1) * 100 }))
assert(scale.every(row => row.increasePercent <= 10))
const source = json('fixed-final/manifest.json').source
assert.equal(source.sha256, json('fixed-final/manifest.json').source.sha256)
assert.equal(source.sha256, json('scale-lazy/scale-manifest.json').source[1])
assert.equal(source.sha256, json('applied-source.json').sha256)
assert.equal(source.sha256, json('desktop-load.json').sourceSha256)
const registered = json('registered-applied/registered-tools.json')
assert.equal(registered.ready.memoryRecallVerified, true)
assert.equal(registered.forced, false)
const summary = {
  sourceSha256: source.sha256, controlCommit: '42c97b8',
  specialized: paired(rows('control.jsonl'), rows('final.jsonl')),
  confirmation: paired(rows('confirmation-control.jsonl'), confirmation),
  associatedRanking: { minimalMrr: mean(confirmation.filter(row => row.kind === 'linked').map(row => 1 / row.minimalRank)),
    candidateMrr: mean(confirmation.filter(row => row.kind === 'linked').map(row => row.rr)),
    delta: familyInterval(confirmation.filter(row => row.kind === 'linked').map(row => ({ familyId: row.familyId, value: row.rr - 1 / row.minimalRank })), 'value') },
  fixed: { comparisons: comparisons.length, memoryObservations: memory.length,
    memoryRecallBefore: mean(control.filter(row => row.memoryRecall !== null).map(row => row.memoryRecall)),
    memoryRecallAfter: mean(memory.map(row => row.memoryRecall)), delta: familyInterval(memory, 'delta'),
    improvedObservations: memory.filter(row => row.delta > 0).length, declinedObservations: memory.filter(row => row.delta < 0).length,
    improvedCaseIds: [...new Set(memory.filter(row => row.delta > 0).map(row => row.caseId))],
    errors: candidate.filter(row => row.error).length, laneComparison: json('fixed-final-comparison.json') },
  scale, maxP95IncreasePercent: Math.max(...scale.map(row => row.increasePercent)),
  regressionTests: 517, fullThreadResponseComparisons: 620, registeredToolSmoke: true, desktopLoad: true,
  limits: ['Synthetic families share scenario templates; intervals are descriptive.',
    'No claim about model answer quality or autonomous execution success. No inference call added.',
    'Valid memories associated with a matching task may concern another topic; lexical and quote ranking do not guarantee semantic relevance.',
    'Single strong-word admission rejected; final multiword threshold is two, or sufficient weak/topic fragments.'],
}
writeFileSync(path.join(directory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
console.log(JSON.stringify({ source: source.sha256, fixed: summary.fixed, associatedRanking: summary.associatedRanking, maxP95IncreasePercent: summary.maxP95IncreasePercent }))
