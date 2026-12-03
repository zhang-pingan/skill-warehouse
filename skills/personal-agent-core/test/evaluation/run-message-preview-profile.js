/** Load message-preview ranking in a supported isolated Harness profile with synthetic sources. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { copyFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFixture } from './fixture.js'
import { messagePreviewCorpus } from './message-preview-run.js'
import { runScaleProfile } from './run-memory-recall-profile.js'
const [source, checkout, output] = process.argv.slice(2).map(value => path.resolve(value))
await mkdir(output, { recursive: true })
const root = await mkdtemp(path.join(os.tmpdir(), 'r025-registered-')), data = messagePreviewCorpus('confirm')
data.corpus.families = data.corpus.families.slice(0, 1)
const f = await createFixture(data.corpus, { source })
try {
  f.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const seed = path.join(root, 'seed.sqlite'); copyFileSync(f.service.config.databasePath, seed)
  const queries = data.cases.filter(row => row.familyId === data.corpus.families[0].id && ['strong', 'small', 'late-phrase'].includes(row.kind)).flatMap(item =>
    ['search_history', 'memory_search', 'route', 'execute'].map(action => ({ action, query: item.query, queryWeights: item.queryWeights,
      projectId: f.maps.projects.get(item.projectId), limit: 1,
      ...(['route', 'execute'].includes(action) ? { objective: 'Continue the documented settings', intent: 'continue' } : {}),
      expectedTaskId: item.id, expectedEvidenceId: f.maps.messages.get(item.target), expectedText: item.expectedText })))
  const result = await runScaleProfile({ source, checkout, output, directory: path.join(root, 'profile'), seedDatabase: seed,
    count: 3, repetition: 'r025', queries, probe: 'message-preview-profile-probe.js' })
  if (!result.ready?.messagePreviewVerified) throw new Error('Registered message-preview check did not complete')
  await writeFile(path.join(output, 'registered-tools.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
} finally { await f.close(); await rm(root, { recursive: true, force: true }) }
