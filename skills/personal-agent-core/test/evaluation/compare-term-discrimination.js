/** Compare complete match sets, pagination and family-paired IDF ranking gains. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { familyInterval, mean } from './score.js'
const directory = path.resolve(process.argv[2])
const read = file => readFileSync(path.join(directory, file), 'utf8').trim().split('\n').map(JSON.parse)
const control = read('control.jsonl'), candidate = read('candidate.jsonl')
const key = row => [row.archived, row.repeat, row.id, row.lane, row.limit].join('/')
const original = new Map(control.map(row => [key(row), row]))
assert.equal(control.length, candidate.length)
let membershipChanges = 0, guardRegressions = 0
const paired = candidate.map(row => {
  const before = original.get(key(row))
  assert(before, key(row))
  if (JSON.stringify(before.matchSet) !== JSON.stringify(row.matchSet) || before.total !== row.total) membershipChanges++
  if (!['rare', 'distributed'].includes(row.kind) && row.rr < before.rr) guardRegressions++
  return { ...row, gain: row.rr - before.rr, before: before.rr }
})
assert.equal(membershipChanges, 0, 'Match IDs, terms, evidence or total changed')
assert.equal(guardRegressions, 0, 'Coverage/expression/rare-noise guard regression')
assert.deepEqual(read('control-recent.jsonl'), read('candidate-recent.jsonl'), 'Recent ordering changed')
const primary = paired.filter(row => row.lane === 'history' && row.limit === 20 && ['rare', 'distributed'].includes(row.kind))
const gain = familyInterval(primary, 'gain')
const groups = [...new Set(paired.map(row => row.kind))].flatMap(kind => ['history', 'memory', 'discover'].flatMap(lane => [1, 10, 20, 50].map(limit => {
  const rows = paired.filter(row => row.kind === kind && row.lane === lane && row.limit === limit)
  return { kind, lane, limit, controlMrr: mean(rows.map(row => row.before)), candidateMrr: mean(rows.map(row => row.rr)),
    controlRecall: mean(rows.map(row => Number(row.before > 0))), candidateRecall: mean(rows.map(row => row.recall)), gain: familyInterval(rows, 'gain') }
})))
const result = { pairs: paired.length, primary: { control: mean(primary.map(row => row.before)), candidate: mean(primary.map(row => row.rr)), gain },
  membershipChanges, guardRegressions, recentEqual: true, groups, passed: gain.value >= 0.05 && gain.low > 0 }
writeFileSync(path.join(directory, 'comparison.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ ...result, groups: undefined }))
