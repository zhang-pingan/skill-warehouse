/** Preserve task and memory metrics while reporting intended preview order and membership changes. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { mean } from './score.js'
const root = path.resolve(process.argv[2]), candidateDirectory = process.argv[3] ?? 'fixed-candidate', suffix = process.argv[4] ?? ''
const load = directory => readFileSync(path.join(directory, 'retrieval.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
const a = load(path.join(root, 'fixed-control')), b = load(path.join(root, candidateDirectory))
assert.equal(a.length, b.length)
const evidenceOrderChanges = [], evidenceSetChanges = [], metricChanges = []
for (let i = 0; i < a.length; i++) {
  const old = a[i], row = b[i]
  for (const key of ['caseId', 'lane', 'limit', 'repeat', 'bodyState', 'cachePass', 'error', 'taskRecall', 'taskMrr', 'memoryRecall', 'coverage']) assert.deepEqual(row[key], old[key])
  assert.deepEqual(row.observed.taskIds, old.observed.taskIds); assert.deepEqual(row.observed.memoryIds, old.observed.memoryIds)
  const change = { caseId: row.caseId, lane: row.lane, before: old.observed.evidenceIds, after: row.observed.evidenceIds }
  if (JSON.stringify(change.before) !== JSON.stringify(change.after)) evidenceOrderChanges.push(change)
  if (JSON.stringify([...change.before].sort()) !== JSON.stringify([...change.after].sort())) evidenceSetChanges.push(change)
  if (row.evidenceRecall !== old.evidenceRecall) metricChanges.push({ caseId: row.caseId, lane: row.lane, before: old.evidenceRecall, after: row.evidenceRecall })
}
assert(metricChanges.every(row => row.after >= row.before), 'Fixed source evidence recall regressed')
const result = { comparisons: a.length, taskIdsAndOrderEqual: true, memoryIdsAndOrderEqual: true, taskAndMemoryMetricsEqual: true,
  errors: b.filter(row => row.error).length, evidenceOrderChanges: evidenceOrderChanges.length, evidenceSetChanges: evidenceSetChanges.length,
  evidenceMetricChanges: metricChanges, details: { evidenceOrderChanges, evidenceSetChanges },
  source: ['fixed-control', candidateDirectory].map(dir => JSON.parse(readFileSync(path.join(root, dir, 'manifest.json'), 'utf8')).source.sha256) }
writeFileSync(path.join(root, 'fixed-comparison' + suffix + '.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
const original = load(new URL('./results/b0-retrieval-2026-11-19/', import.meta.url).pathname), cumulative = {}
for (const lane of ['history', 'memory', 'discovery']) for (const metric of ['taskRecall', 'taskMrr', 'evidenceRecall', 'memoryRecall']) {
  const values = Object.fromEntries([['B0', original], ['R024', a], ['R025', b]].map(([version, rows]) => [version, rows.filter(row => row.lane === lane && row[metric] !== null)]))
  if (values.R025.length) cumulative[lane + '/' + metric] = Object.fromEntries(Object.entries(values).map(([version, rows]) => [version, { observations: rows.length, mean: mean(rows.map(row => row[metric])) }]))
}
writeFileSync(path.join(root, 'cumulative' + suffix + '.json'), JSON.stringify(cumulative, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ ...result, details: undefined }))
