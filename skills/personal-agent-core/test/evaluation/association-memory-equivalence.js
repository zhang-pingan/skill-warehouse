/** Replay original memory tool arguments in fresh synthetic ledgers. Compare raw renderer bytes without text substitutions. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFixture, defaultSource, digest, sourceManifest } from './fixture.js'

const [directory, output] = process.argv.slice(2)
const read = file => readFileSync(path.join(directory, file), 'utf8')
const manifest = JSON.parse(read('manifest.json'))
const raw = read('raw.jsonl')
const recorded = raw.trim().split('\n').map(JSON.parse)
assert.deepEqual(recorded.map(({ repeat, id, version }) => ({ repeat, id, version })), manifest.schedule)
const versions = { control: path.resolve(directory, 'candidate'), candidate: defaultSource }
const sources = Object.fromEntries(Object.entries(versions).map(([name, source]) => [name, sourceManifest(source)]))
assert.deepEqual(sources.control, manifest.sources.candidate)
const tools = []
for (const [version, source] of Object.entries(versions)) {
  const { TOOL } = await import(pathToFileURL(path.join(source, 'index.js')))
  for (const { id, repeat, version: recordedVersion, result } of recorded) {
    const f = await createFixture(manifest.corpus, { source, analysisInputChars: 100000 })
    try {
      const s = f.service
      s.config = { ...s.config, memorySearchIncludeCandidates: true }
      // Temporary roots generate different project IDs. Restore the recorded scope in this synthetic database only.
      const db = s.database.db
      const key = f.maps.projects.get('harbor')
      assert(result.scopeProjectId && key)
      s.database.transaction(() => {
        db.exec('PRAGMA defer_foreign_keys = ON')
        for (const table of ['projects', 'project_locations', 'project_aliases']) {
          db.prepare('UPDATE ' + table + ' SET project_id=? WHERE project_id=?').run(result.scopeProjectId, key)
        }
      })
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      const messages = result.events.filter(e => e.type === 'tool/result').map(e => e.data.message)
      assert.equal(messages.length, result.toolCalls.length)
      for (const call of result.toolCalls) {
        const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
        assert(['memory_search','memory_get'].includes(args.action))
        const message = messages.find(m => m.toolCallId === call.id)
        assert(!message.isError)
        const text = TOOL.output.render(args, await s.operate(args))[0].text
        assert.equal(text, message.content[0].text, id + ' ' + args.action)
        tools.push({ version, recordedVersion, id, repeat, call: call.id, action: args.action, chars: text.length, sha256: digest(text) })
      }
    } finally { await f.close() }
  }
}
writeFileSync(output, JSON.stringify({ scope: 'Offline tool re-execution only. No model attempts.', sources,
  originalHash: digest(raw), requests: recorded.length, callsPerVersion: tools.length / 2, tools }, null, 2) + '\n', { flag: 'wx' })
console.log(recorded.length, 'previous requests,', tools.length / 2, 'exact tool results per version')
