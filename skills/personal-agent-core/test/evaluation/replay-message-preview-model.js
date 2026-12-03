/** Replay every measured model input and source-read request on a behavior-preserving resource candidate. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { messagePreviewCorpus } from './message-preview-run.js'
const [source, modelDirectory, output] = process.argv.slice(2)
const rows = readFileSync(path.join(modelDirectory, 'model.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.version === 'candidate')
const data = messagePreviewCorpus('confirm'); data.corpus.families = data.corpus.families.slice(0, 2)
const f = await createFixture(data.corpus, { source }), results = []
const canonical = value => JSON.parse(JSON.stringify(value).replace(/project_[a-f0-9]+/gu, '<project>'))
try {
  const { associationCandidateView } = await import(pathToFileURL(path.join(source, 'lib/execution-info.js')))
  for (const row of rows) {
    const item = data.cases.find(item => item.id === row.id)
    const args = { query: item.query, queryWeights: item.queryWeights, projectId: f.maps.projects.get(item.projectId), limit: 20 }
    let toolResult
    if (row.lane === 'discover') {
      const result = await f.service.readQuery('discover', { ...args, objective: 'Continue the documented settings' })
      toolResult = { candidates: result.candidates.map(associationCandidateView), coverage: result.coverage }
    } else toolResult = await f.service.operate({ ...args, action: row.lane === 'history' ? 'search_history' : 'memory_search' })
    assert.deepEqual(canonical(toolResult), canonical(row.toolResult), row.id + ' model input')
    let reads = 0
    for (const attempt of row.attempts) {
      if (!attempt.read) continue
      const read = await f.service.operate({ ...attempt.request, projectId: args.projectId })
      assert.deepEqual(canonical(read), canonical(attempt.read), row.id + ' step ' + attempt.step)
      reads++
    }
    results.push({ id: row.id, repeat: row.repeat, lane: row.lane, reads, inputHash: digest(JSON.stringify(canonical(toolResult))) })
  }
} finally { await f.close() }
writeFileSync(output, JSON.stringify({ source: sourceManifest(source), modelSource: JSON.parse(readFileSync(path.join(modelDirectory, 'manifest.json'), 'utf8')).sources[1].sha256,
  comparisons: results.length, reads: results.reduce((n, row) => n + row.reads, 0), modelInputsAndSourceReadsEqual: true, results,
  limitation: 'No new model requests. Original model measurements keep their initial candidate source identity; this establishes equal actual inputs and source responses for the resource-only candidate.' }, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ comparisons: results.length, reads: results.reduce((n, row) => n + row.reads, 0), modelInputsAndSourceReadsEqual: true }))
