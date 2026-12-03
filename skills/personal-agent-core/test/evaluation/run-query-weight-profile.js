/** Load the caller-weight candidate through a supported isolated Harness profile and its registered tool. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { copyFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFixture } from './fixture.js'
import { queryWeightCorpus } from './query-weight-run.js'
import { runScaleProfile } from './run-memory-recall-profile.js'
const [source, checkout, output] = process.argv.slice(2).map(value => path.resolve(value))
await mkdir(output, { recursive: true })
const root = await mkdtemp(path.join(os.tmpdir(), 'r023-registered-'))
const data = queryWeightCorpus('confirm')
data.corpus.families = data.corpus.families.slice(0, 1)
const f = await createFixture(data.corpus, { source })
try {
  f.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const seed = path.join(root, 'seed.sqlite')
  copyFileSync(f.service.config.databasePath, seed)
  const item = data.cases[0]
  const args = { query: item.query, queryWeights: item.queryWeights, projectId: f.maps.projects.get(item.projectId), limit: 1 }
  const queries = ['search_history','memory_search','route','execute'].map(action => ({ action, ...args,
    ...(['route','execute'].includes(action) ? { objective: 'Continue operations', intent: 'continue' } : {}), expectedTaskId: item.target, expectedTerm: '山茶' }))
  const result = await runScaleProfile({ source, checkout, output, directory: path.join(root, 'profile'), seedDatabase: seed,
    count: 25, repetition: 'r023', queries, probe: 'query-weight-profile-probe.js' })
  if (!result.ready?.queryWeightVerified) throw new Error('Registered query weight check did not complete')
  await writeFile(path.join(output, 'registered-tools.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
} finally { await f.close(); await rm(root, { recursive: true, force: true }) }
