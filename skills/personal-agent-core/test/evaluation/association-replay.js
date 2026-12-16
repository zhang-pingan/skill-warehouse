/** Replay persisted native tool messages and verify their renderer against a fresh registered Web profile. */
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, defaultSource, digest, sourceManifest } from './fixture.js'
import { runScaleProfile } from './run-memory-recall-profile.js'

const [checkout, main, output] = process.argv.slice(2).map(file => path.resolve(file))
mkdirSync(output, { mode: 0o700 })
const raw = readFileSync(path.join(main, 'raw.jsonl'), 'utf8')
const manifest = JSON.parse(readFileSync(path.join(main, 'manifest.json')))
const rows = []
for (const { version, id, repeat, result } of raw.trim().split('\n').map(JSON.parse)) {
  const messages = result.events.filter(e => e.type === 'tool/result').map(e => e.data.message)
  const calls = result.toolCalls.map(call => ({ id: call.id, args: typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments }))
  const replay = messages.map(message => {
    const { args } = calls.find(call => call.id === message.toolCallId)
    assert(!message.isError)
    const text = message.content[0].text
    const view = JSON.parse(text)
    if (args.action === 'search_history') {
      assert(view.results.length)
      if (version === 'control') assert.deepEqual(view.records, view.results)
      else assert(!('records' in view))
    }
    if (args.action === 'memory_search' && version === 'candidate') assert(!('memoryRetrieval' in view))
    if (view.type === 'session-task' && version === 'candidate') {
      for (const msg of view.messages) for (const owner of msg.owners) if (owner.id === view.id) assert(!('title' in owner))
    }
    return { args, sha256: digest(text), chars: text.length }
  })
  assert.equal(messages.length, calls.length)
  const actions = calls.map(c => c.args.action)
  rows.push({ version, id, repeat, sessionId: result.sessionId, replay, reads: actions.filter(action => action === 'memory_get').length,
    dispatches: actions.filter(action => action === 'execute').length, firstTurnTokens: result.attempts[0].usage.inputTokens })
}
const summary = Object.fromEntries(['control','candidate'].map(version => {
  const own = rows.filter(item => item.version === version)
  return [version, { requests: own.length, results: own.flatMap(item => item.replay).length,
    reads: own.reduce((n, item) => n + item.reads, 0), dispatches: own.reduce((n, item) => n + item.dispatches, 0),
    firstTurnMean: own.reduce((n, item) => n + item.firstTurnTokens, 0) / own.length }]
}))
writeFileSync(path.join(output, 'replay.json'), JSON.stringify({ rawHash: digest(raw), summary, rows }, null, 2) + '\n', { flag: 'wx' })
console.log(summary)
const f = await createFixture(manifest.corpus)
try {
  f.service.database.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const seedDatabase = path.join(output, 'seed.sqlite')
  copyFileSync(f.service.config.databasePath, seedDatabase)
  const queries = [{ action: 'search_history', query: '桥湾 渡轮 改签' }, { action: 'search_history', query: '冷链', offset: 1, limit: 1 },
    { action: 'search_history', query: 'nomatch987' }, { action: 'memory_search', query: '冷链', queryWeights: [{ term: '冷链', weight: 3 }] },
    { action: 'memory_get', sessionTaskId: 'task-ferry' }]
  const result = await runScaleProfile({ checkout, source: defaultSource, output, directory: path.join(output, 'profile'),
    seedDatabase, count: f.counts.history_messages, repetition: 'association', queries, probe: 'association-profile-probe.js' })
  assert.equal(result.ready.results.length, queries.length)
  writeFileSync(path.join(output, 'registered.json'), JSON.stringify({ source: sourceManifest(), ...result }, null, 2) + '\n', { flag: 'wx' })
  console.log('Registered calls', result.ready.results.length)
} finally {
  rmSync(path.join(output, 'profile', 'harness-home', '.credentials.yaml'), { force: true })
  await f.close()
}
