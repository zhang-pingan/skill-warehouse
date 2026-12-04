/** Replay measured model inputs and read actions against the final behavior-equivalent candidate. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest } from './fixture.js'
import { rawPartialRecallCorpus } from './raw-partial-recall.js'
const [source, measuredDirectory, output] = process.argv.slice(2)
const rows = readFileSync(path.join(measuredDirectory, 'model.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.version === 'candidate')
const data = rawPartialRecallCorpus('confirm'), cases = data.cases.filter(row => row.category === 'partial-target').slice(0, 8)
const f = await createFixture(data.corpus, { source }), results = []
const canonical = value => JSON.parse(JSON.stringify(value, (key, item) => key === 'routeDecisionId' ? '<route-decision>' : item).replace(/project_[a-f0-9]+/gu, '<project>'))
try {
  for (const row of rows) {
    const item = cases.find(candidate => candidate.id === row.id)
    const args = { action: row.action, query: item.query, projectId: f.maps.projects.get(item.projectId), limit: 1,
      ...(['route', 'execute'].includes(row.action) ? { objective: 'Continue the adopted source rule', intent: 'continue' } : {}) }
    const initial = await f.service.operate(args)
    assert.deepEqual(canonical(initial), canonical(row.initialResponse), row.id + ' model-visible input')
    let reads = 0, failures = 0
    for (const attempt of row.attempts) {
      if (attempt.read) {
        const read = await f.service.operate({ ...attempt.request, projectId: args.projectId })
        assert.deepEqual(canonical(read), canonical(attempt.read), row.id + ' source read')
        reads++
      } else if (attempt.error && attempt.request) {
        try { await f.service.operate({ ...attempt.request, projectId: args.projectId }); assert.fail(row.id + ' invalid read became valid') }
        catch (error) { assert.equal(error.code ?? null, attempt.error.code ?? null); failures++ }
      }
    }
    results.push({ id: row.id, repeat: row.repeat, action: row.action, reads, replayedFailures: failures })
  }
} finally { await f.close() }
const measured = JSON.parse(readFileSync(path.join(measuredDirectory, 'manifest.json'), 'utf8')).sources[1].sha256
writeFileSync(output, JSON.stringify({ source: sourceManifest(source), measuredSource: measured, comparisons: results.length,
  reads: results.reduce((n,row)=>n+row.reads,0), replayedFailures: results.reduce((n,row)=>n+row.replayedFailures,0), equal: true,
  normalization: 'Only generated project IDs and routeDecisionId; source IDs, order, decision, explanations, reads and errors are compared.' }, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ comparisons: results.length, reads: results.reduce((n,row)=>n+row.reads,0), replayedFailures: results.reduce((n,row)=>n+row.replayedFailures,0), equal: true }))
