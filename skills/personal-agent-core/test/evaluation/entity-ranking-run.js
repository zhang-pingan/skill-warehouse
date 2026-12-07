/** Compare actual entity selection while checking all other memory_search groups byte for byte. */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest, digest, loadJson } from './fixture.js'
import { entityRankingCorpus, entityRankingFixture } from './entity-ranking.js'
import { familyInterval } from './score.js'

const [controlArg, candidateArg, outputArg, split = 'confirm'] = process.argv.slice(2)
if (!controlArg || !candidateArg || !outputArg) throw new Error('Usage: node test/evaluation/entity-ranking-run.js /control /candidate /new-output [explore|confirm]')
const sources = { control: path.resolve(controlArg), candidate: path.resolve(candidateArg) }, output = path.resolve(outputArg)
const data = entityRankingCorpus(split), rows = []
mkdirSync(output, { recursive: true })
const manifest = { sources: Object.fromEntries(Object.entries(sources).map(([key, source]) => [key, sourceManifest(source)])),
  datasetSha256: digest(JSON.stringify(data)), split, bodyStates: ['hot', 'archived'], limits: [1, 10, 20, 100],
  repeats: 3, familyCount: split === 'confirm' ? 12 : 8, caseCount: data.cases.length }
writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
let unchangedOtherGroups = 0, equalFullSets = 0
const stripIds = value => JSON.stringify(value).replace(/project_[0-9a-f]+/gu, '<project>')
for (const coldBodies of [false, true]) for (let repeat = 0; repeat < 3; repeat++) {
  const fixtures = {}
  try {
    for (const [version, source] of Object.entries(sources)) fixtures[version] = await entityRankingFixture(data, { source, coldBodies })
    for (const item of data.cases) for (const limit of [1, 10, 20, 100]) {
      const values = {}
      for (const [version, f] of Object.entries(fixtures)) {
        const response = await f.service.operate({ action: 'memory_search', query: item.query, projectId: f.maps.projects.get(item.projectId), limit })
        const expectedId = f.maps.entities.get(item.expectedEntityId), rank = response.entities.findIndex(row => row.id === expectedId) + 1
        const row = { version, id: item.id, familyId: item.familyId, kind: item.kind, coldBodies, repeat, limit,
          recall: Number(rank > 0), mrr: rank ? 1 / rank : 0, entityIds: response.entities.map(row => row.id) }
        rows.push(row); values[version] = response
        appendFileSync(path.join(output, 'runs.jsonl'), JSON.stringify(row) + '\n')
      }
      const { entities: first, ...restFirst } = values.control
      const { entities: second, ...restSecond } = values.candidate
      assert.equal(stripIds(restFirst), stripIds(restSecond), `${item.id}: non-entity result changed`)
      unchangedOtherGroups++
      if (limit === 100) {
        assert.equal(JSON.stringify([...first].sort((a,b) => a.id.localeCompare(b.id))), JSON.stringify([...second].sort((a,b) => a.id.localeCompare(b.id))))
        equalFullSets++
      }
    }
  } finally { for (const fixture of Object.values(fixtures)) await fixture.close() }
}
const pairs = rows.filter(row => row.version === 'control' && row.limit === 20).map(control => {
  const candidate = rows.find(row => row.version === 'candidate' && row.id === control.id && row.repeat === control.repeat
    && row.coldBodies === control.coldBodies && row.limit === control.limit)
  return { familyId: control.familyId, recall: candidate.recall - control.recall, mrr: candidate.mrr - control.mrr }
})
const quality = { recallGain: familyInterval(pairs, 'recall'), mrrGain: familyInterval(pairs, 'mrr') }
let fixedComparisons = 0
const baseCorpus = loadJson('corpus.json'), labels = loadJson('cases.json').cases.filter(item => ['explore', 'validation'].includes(item.split))
const f = {}
try {
  for (const [version, source] of Object.entries(sources)) f[version] = await createFixture({ ...baseCorpus, families: baseCorpus.families.filter(row => ['explore', 'validation'].includes(row.split)) }, { source })
  for (const item of labels) for (const includeHistory of [false,true]) {
    const responses = []
    for (const fixture of Object.values(f)) responses.push(await fixture.service.operate({ action: 'memory_search', query: item.searchQuery,
      ...item.filters, asOf: item.asOf ?? '2026-11-18T00:00:00.000Z', limit: 20, includeHistory }))
    assert.equal(stripIds(responses[0]), stripIds(responses[1]), `${item.id}: fixed memory result changed`)
    fixedComparisons++
  }
} finally { for (const fixture of Object.values(f)) await fixture.close() }
const summary = { split, observations: rows.length, quality, unchangedOtherGroups, equalFullSets, fixedComparisons,
  groups: Object.fromEntries(Object.keys(sources).map(version => [version, Object.fromEntries(['canonical','alias','phrase'].map(kind => {
    const group = rows.filter(row => row.version === version && row.kind === kind && row.limit === 20)
    return [kind, { runs: group.length, recall: group.reduce((s,r) => s+r.recall,0) / group.length, mrr: group.reduce((s,r)=>s+r.mrr,0) / group.length }]
  }))])),
  passed: quality.recallGain.value >= .1 && quality.recallGain.low > 0 && quality.mrrGain.value > 0 && quality.mrrGain.low > 0 }
for (const [version, source] of Object.entries(sources)) assert.equal(sourceManifest(source).sha256, manifest.sources[version].sha256)
writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify(summary))
