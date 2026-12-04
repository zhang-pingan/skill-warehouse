/** Verify R-027 through actual registered tools in a supported isolated Web profile. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { copyFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createFixture } from './fixture.js'
import { rawPartialRecallCorpus } from './raw-partial-recall.js'
import { runScaleProfile } from './run-memory-recall-profile.js'
const [source, checkout, output] = process.argv.slice(2).map(value => path.resolve(value))
await mkdir(output, { recursive: true })
const temp = await mkdtemp(path.join(os.tmpdir(), 'r027-registered-')), data = rawPartialRecallCorpus('confirm')
const fixture = await createFixture(data.corpus, { source })
try {
  fixture.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const seed = path.join(temp, 'seed.sqlite'); copyFileSync(fixture.service.config.databasePath, seed)
  const find = (category, index) => data.cases.find(row => row.category === category && row.familyId === `r027-confirm-${index}`)
  const partial = find('partial-target', 4), strict = find('partial-target', 0), identifier = data.cases.find(row => row.category === 'identifier-guard')
  const queries = [
    { action: 'search_history', query: strict.query, projectId: fixture.maps.projects.get(strict.projectId), limit: 1, expectedId: 'source-0-strict-decoy', expectedExtent: 'all-terms', expectedTerms: strict.terms, expectedContent: 'catalogue index' },
    ...['search_history', 'memory_search'].map(action => ({ action, query: partial.query, projectId: fixture.maps.projects.get(partial.projectId), limit: 1,
      expectedId: partial.target, expectedExtent: 'partial-terms', expectedTerms: partial.terms.slice(0, 3), expectedContent: partial.targetToken })),
    ...['route', 'execute'].map(action => ({ action, query: partial.query, projectId: fixture.maps.projects.get(partial.projectId), limit: 1, objective: 'Continue the adopted source rule', intent: 'continue',
      expectedId: partial.target, expectedExtent: 'partial-terms', expectedTerms: partial.terms.slice(0, 3), expectedContent: partial.targetToken })),
    { action: 'search_history', query: identifier.query, projectId: fixture.maps.projects.get(identifier.projectId), limit: 1,
      expectedId: identifier.strictTarget, expectedExtent: 'all-terms', expectedTerms: identifier.terms, expectedContent: 'verified source' },
  ]
  const result = await runScaleProfile({ source, checkout, output, directory: path.join(temp, 'profile'), seedDatabase: seed,
    count: 12, repetition: 'r027', queries, probe: 'raw-partial-profile-probe.js' })
  if (!result.ready?.rawPartialVerified) throw new Error('Registered R-027 checks did not complete')
  await writeFile(path.join(output, 'registered-tools.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
} finally { await fixture.close(); await rm(temp, { recursive: true, force: true }) }
