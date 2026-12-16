/** Audit recorded memory pilot queries and reads. No inference or database access. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { digest } from './fixture.js'
import { mean, quantile } from './score.js'
import { scoreMemory } from './association-memory.js'

const [directory, output] = process.argv.slice(2)
const read = file => readFileSync(path.join(directory, file), 'utf8')
const manifest = JSON.parse(read('manifest.json'))
const raw = read('raw.jsonl')
const rows = read('rows.jsonl').trim().split('\n').map(JSON.parse)
const recorded = raw.trim().split('\n').map(JSON.parse)
for (const list of [rows, recorded]) assert.deepEqual(list.map(({ repeat, id, version }) => ({ repeat, id, version })), manifest.schedule)
const sources = new Map(manifest.corpus.families.map(f => [f.id, f.sessions[0].messages[0].text]))

const observations = recorded.map(({ id, version, repeat, result }, i) => {
  const c = manifest.cases[id]
  const row = rows[i]
  const calls = (result.toolCalls ?? []).map(call => typeof call.arguments === 'string' ? { ...call, arguments: JSON.parse(call.arguments) } : call)
  const score = scoreMemory(id, c, result, calls)
  for (const [key, value] of Object.entries(score)) assert.equal(row[key], value)
  const messages = new Map((result.events ?? []).filter(e => e.type === 'tool/result').map(e => [e.data.message.toolCallId, e.data.message]))
  const evidence = new Set(), opened = new Set(), unexpected = [], pages = []
  let chars = 0
  for (const { id: callId, arguments: args } of calls) {
    const message = messages.get(callId)
    if (!message || message.isError) {
      unexpected.push(callId)
      continue
    }
    const text = message.content[0].text
    chars += text.length
    const value = JSON.parse(text)
    if (args.action === 'memory_search') {
      pages.push({ query: args.query, memoryOffset: args.memoryOffset ?? 0, offset: args.offset ?? 0, limit: args.limit,
        remaining: value.memoryPage.remaining, moreHistory: value.historyPage.hasMore, moreMemory: value.memoryPage.hasMore })
      for (const memory of value.memories) for (const source of memory.sources) {
        const key = result.evidenceMap[source.evidenceId]
        if (!sources.has(key) || sources.get(key) !== source.quote || !memory.sessionTasks.some(task => task.id === 't-' + key)
            || id === 'scoped' && !['seal','seal-related','seal-draft'].includes(key)) unexpected.push(callId)
        evidence.add(key)
      }
    } else if (args.action === 'memory_get') {
      const key = args.sessionTaskId?.slice(2)
      if (!evidence.has(key) || id === 'scoped' && (value.projectId !== result.scopeProjectId || value.sourceSystem !== 'dsh')) unexpected.push(callId)
      if (args.evidenceId) {
        if (value.id !== args.evidenceId || result.evidenceMap[value.id] !== key || value.content !== sources.get(key)
            || value.source.citation.externalId !== 's-' + key || value.source.citation.system !== 'dsh') unexpected.push(callId)
        else opened.add(key)
      } else if (args.sessionTaskId !== value.id || !value.messages.some(m => result.evidenceMap[m.evidenceId] === key)) unexpected.push(callId)
    } else unexpected.push(callId)
  }
  const ids = (result.text ?? '').match(/evidence_[a-z0-9]+/gu) ?? []
  const citations = ids.map(key => result.evidenceMap[key])
  const supported = c.ids.every(key => citations.includes(key) && evidence.has(key) && (!c.reads || opened.has(key)))
    && citations.every(key => evidence.has(key))
  return { id, version, repeat, ...score, calls: row.calls, tokens: row.tokens, elapsedMs: row.elapsedMs, chars,
    timeout: result.error?.name === 'TimeoutError', error: result.error, opened: [...opened], citations, supported,
    pages, unexpected, verified: score.success && supported && !unexpected.length }
})

function summary(list) {
  const sum = key => list.reduce((n, r) => n + Number(r[key]), 0)
  return { n: list.length, verified: sum('verified'), timeouts: sum('timeout'), calls: sum('calls'), searches: sum('searches'),
    reads: sum('reads'), extra: sum('extra'), toolChars: sum('chars'), errors: sum('errors'), dispatches: sum('dispatches'),
    meanTokens: list.every(r => r.tokens != null) ? sum('tokens') / list.length : null,
    meanMs: mean(list.map(r => r.elapsedMs)), p95: quantile(list.map(r => r.elapsedMs), .95) }
}
const groups = Object.fromEntries(['control','candidate'].map(version => {
  const list = observations.filter(r => r.version === version)
  return [version, { all: summary(list), ...Object.fromEntries(Object.entries(Object.groupBy(list, r => r.id)).map(([id, items]) => [id, summary(items)])) }]
}))
writeFileSync(output, JSON.stringify({ scope: 'Recorded tools only. Review the meaning of answers separately.', rawHash: digest(raw),
  sources: manifest.sources, groups, observations }, null, 2) + '\n', { flag: 'wx' })
console.log(groups.control.all, groups.candidate.all)
