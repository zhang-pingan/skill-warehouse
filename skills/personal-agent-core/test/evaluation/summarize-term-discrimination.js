/** Summarize the frozen IDF experiment, keeping rank losses and all model attempts visible. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { mean, quantile } from './score.js'
const root = path.resolve(process.argv[2])
const json = file => JSON.parse(readFileSync(path.join(root, file), 'utf8'))
const lines = file => readFileSync(path.join(root, file), 'utf8').trim().split('\n').map(JSON.parse)
const save = (file, value) => writeFileSync(path.join(root, file), JSON.stringify(value, null, 2) + '\n')
const a = lines('fixed-control/retrieval.jsonl'), b = lines('fixed-candidate/retrieval.jsonl')
assert.equal(a.length, b.length)
const metrics = {}, changes = [], rankLosses = new Map()
let membershipDifferences = 0
for (let i = 0; i < b.length; i++) {
  const before = a[i], after = b[i]
  for (const key of ['caseId','repeat','bodyState','cachePass','lane','limit']) assert.equal(before[key], after[key])
  if (JSON.stringify(before.observed) !== JSON.stringify(after.observed)) changes.push({ caseId: after.caseId, lane: after.lane, limit: after.limit })
  for (const key of Object.keys(after.observed)) if (JSON.stringify([...before.observed[key]].sort()) !== JSON.stringify([...after.observed[key]].sort())) membershipDifferences++
  for (const metric of ['taskRecall','evidenceRecall','memoryRecall','taskMrr']) {
    if (after[metric] === null) continue
    const group = metrics[after.lane + '/' + metric] ??= { control: [], candidate: [], decreases: 0, improvements: 0 }
    group.control.push(before[metric]); group.candidate.push(after[metric])
    group.decreases += Number(after[metric] < before[metric]); group.improvements += Number(after[metric] > before[metric])
    if (metric === 'taskMrr' && after[metric] < before[metric]) rankLosses.set(after.caseId, { caseId: after.caseId, before: before[metric], after: after[metric] })
  }
}
const fixed = { pairs: b.length, errors: b.filter(row => row.error).length, changedOutputs: changes.length, membershipDifferences,
  metrics: Object.fromEntries(Object.entries(metrics).map(([key, group]) => [key, { ...group, control: mean(group.control), candidate: mean(group.candidate) }])),
  rankingLossCases: [...rankLosses.values()], criticalRecallRegressions: Object.entries(metrics).filter(([key]) => !key.endsWith('taskMrr')).reduce((n,[,group]) => n + group.decreases, 0) }
save('fixed-comparison.json', fixed)
const original = readFileSync(path.join(import.meta.dirname, 'results/b0-retrieval-2026-11-19/retrieval.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
const cumulative = Object.fromEntries(Object.keys(metrics).map(key => {
  const [lane, metric] = key.split('/')
  return [key, Object.fromEntries([['B0',original],['R022',a],['R023',b]].map(([version,rows]) => [version, mean(rows.filter(row => row.lane === lane && row[metric] !== null).map(row => row[metric]))]))]
}))
save('cumulative.json', cumulative)
const models = {}
for (const directory of ['model-idf','model-regression']) {
  const rows = lines(directory + '/model.jsonl')
  models[directory] = Object.fromEntries(['control','candidate'].map(version => {
    const group = rows.filter(row => row.version === version)
    const measurements = group.flatMap(row => row.measurements ?? row.attempts?.map(attempt => attempt.inference ?? attempt.measurement).filter(Boolean) ?? [])
    const measuredErrors = group.map(row => row.error?.measurement).filter(Boolean)
    measurements.push(...measuredErrors)
    return [version, { requests: group.length, success: group.reduce((sum,row) => sum + row.success, 0), errors: group.filter(row => row.error).length,
      firstRead: group.reduce((sum,row) => sum + (row.direct ?? 0), 0), calls: measurements.length, usageComplete: measurements.every(row => row.usageComplete),
      inputTokens: measurements.reduce((sum,row) => sum + (row.usage?.inputTokens ?? 0), 0),
      outputTokens: measurements.reduce((sum,row) => sum + (row.usage?.outputTokens ?? 0), 0),
      cacheReadTokens: measurements.reduce((sum,row) => sum + (row.usage?.cacheReadTokens ?? 0), 0),
      totalTokens: measurements.reduce((sum,row) => sum + (row.usage?.totalTokens ?? 0), 0),
      p50: quantile(group.map(row => row.ms), .5), p95: quantile(group.map(row => row.ms), .95) }]
  }))
  const group = models[directory]
  group.tokenRatio = group.candidate.totalTokens / group.control.totalTokens
  group.reportedInputRatio = group.candidate.inputTokens / group.control.inputTokens
}
save('model-metrics.json', models)
const resources = json('resource-followup/summary.json')
const scale = resources.scale, long = json('resource-followup/long-pooled.json')
const summary = { id: 'R-023', control: json('explore/control-manifest.json').source.sha256, candidate: json('explore/candidate-manifest.json').source.sha256,
  explore: json('explore/comparison.json'), confirmation: json('confirm/comparison.json'), fixed, cumulative, models,
  scale: { rows: scale, maxP95Ratio: Math.max(...scale.map(row => row.ratio)), longP95Ratio: resources.longP95Ratio,
    initial: json('scale/summary.json'), followupProtocol: json('resource-followup/manifest.json') },
  longTask: long.map(({ version, repeat, ms, counts, maxRss, total, firstEvidence, expectedEvidence }) => ({ version, repeat, ms, counts, maxRss, total, evidenceCorrect: firstEvidence === expectedEvidence })),
  threadComparisons: json('thread.json').comparisons, registered: json('registered/registered-tools.json').ready.termDiscriminationVerified,
  limits: 'Synthetic shared templates and small model samples; scoped rarity can elevate a distractor. Broad answer quality, full autonomous dispatch and lifecycle were not remeasured.' }
summary.gates = { ranking: summary.confirmation.passed, recall: fixed.criticalRecallRegressions === 0, queryErrors: fixed.errors === 0,
  p95: summary.scale.maxP95Ratio <= 1.10 && summary.scale.longP95Ratio <= 1.10, tokens: Object.values(models).every(row => row.tokenRatio <= 1.10),
  modelProtection: models['model-regression'].candidate.success >= models['model-regression'].control.success,
  integration: summary.registered && summary.threadComparisons === 620 && summary.longTask.every(row => row.evidenceCorrect && row.counts.ftsScans === 1) }
summary.passed = Object.values(summary.gates).every(Boolean)
summary.applicationEligible = summary.passed
summary.costMeasurement = 'Usage fields retain provider-reported input, output, cache reads and total separately. Repeated identical prompts show usage variability; this failed cost protection does not establish a stable causal token increase from IDF.'
save('summary.json', summary)
console.log(JSON.stringify({ passed: summary.passed, gates: summary.gates, fixed: summary.fixed, models: summary.models, maxP95Ratio: summary.scale.maxP95Ratio }))
