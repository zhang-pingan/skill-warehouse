/** Replay existing paired route observations against the current plugin. No model or worker is started. */
import assert from 'node:assert/strict'
import { globSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { mean, quantile } from './score.js'
import { pathToFileURL } from 'node:url'
import { createFixture, digest, sourceManifest } from './fixture.js'
import { stressFixture } from './association-samples.js'
import { route } from './association-route.js'
import { backgroundLanguage } from '../../lib/session-history.js'
import * as errors from '../../lib/managed-analysis.js'

const [original, output] = process.argv.slice(2)
const read = name => readFileSync(path.join(original, name), 'utf8')
const manifest = JSON.parse(read('manifest.json'))
const raw = read('raw.jsonl')
const rows = raw.trim().split('\n').map(JSON.parse)
assert.deepEqual(rows.map(({ repeat, id, version }) => ({ repeat, id, version })), manifest.schedule)
const source = sourceManifest()
const frozen = await import(pathToFileURL(path.resolve(original, 'candidate/lib/managed-analysis.js')))

async function prompt(renderer, request) {
  let text
  await renderer({
    agents: { create: async () => ({ agent: {}, dispose() {} }) }, agentPresets: { mount() {} },
    subagents: { startActivation: async spec => {
      text = spec.prompt[0].text
      return { result: { stopReason: 'completed', output: [{ type: 'text', text: '{}' }] }, dispose() {} }
    } }, sessionPersistence: { flush() {} },
  }, { ...request, signal: undefined, onAssociationStart: undefined })
  return digest(text)
}
// One bounded synthetic analysis per session. Native logs can contain several concatenated frames.
function outputText(version, result) {
  const root = path.join(original, 'native-' + version, 'harness-home', 'sessions')
  const files = globSync('*/' + result.sessionId + '/session.*.jsonl.zstd', { cwd: root })
  assert.equal(files.length, 1)
  let data = readFileSync(path.join(root, files[0]))
  const events = []
  while (data.length) {
    const { buffer, engine } = zstdDecompressSync(data, { info: true })
    assert(engine.bytesWritten > 0)
    data = data.subarray(engine.bytesWritten)
    events.push(...buffer.toString().trim().split('\n').map(JSON.parse))
  }
  const message = events.findLast(event => event.type === 'assistant/message').data.message
  const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('')
  assert.deepEqual(JSON.parse(text.trim().replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, '')), result.value)
  return text
}

const observations = []
for (const { id, repeat, calls, response, version } of rows) {
  const c = manifest.cases[id]
  const { request, result } = calls[0]
  const observation = { id, repeat, version, inputChars: JSON.stringify(request.input).length, attempts: result.attempts.length,
    received: result.ok, activated: !!result.available, error: result.error?.name, status: response.discovery.association.status,
    action: response.decision.action, originalCalled: response.discovery.association.failure?.modelCalled,
    judgments: result.value?.candidates?.length ?? 0, inadequate: result.value?.candidates?.filter(a => a.evidenceSufficient === false).length ?? 0,
    omittedReasons: result.value?.candidates?.filter(a => !Object.hasOwn(a, 'reason')).length ?? 0 }
  if (result.ok) observation.outputChars = outputText(version, result).length
  observations.push(observation)
  if (version === 'control') continue
  const fixture = c.ledger !== undefined ? await stressFixture(600, c.ledger) : await createFixture(manifest.corpus)
  try {
    const { service } = fixture
    let sent
    const harness = { selection: result.model, infer: async options => {
      sent = options
      if (!result.ok) throw Object.assign(new Error(result.error.message), { measurement: result })
      return result
    } }
    const rerun = await route({ fixtures: { [id]: fixture }, language: backgroundLanguage, errors, harness }, id, c)
    if (fixture.request) {
      assert.equal(sent.input.projectId, fixture.request.projectId)
      sent.input.projectId = request.input.projectId
    }
    for (const key of ['input', 'instructions', 'maxInputChars', 'maxOutputChars', 'budgetMs']) {
      assert.equal(digest(JSON.stringify(sent[key])), digest(JSON.stringify(request[key])), id + ' changed ' + key)
    }
    observation.promptHash = await prompt(errors.managedAnalysis, sent)
    assert.equal(observation.promptHash, await prompt(frozen.managedAnalysis, request))
    const current = rerun.raw.response
    const association = current.discovery.association
    assert.equal(association.status, observation.status)
    assert.equal(current.decision.action, observation.action)
    assert.equal(current.target?.sessionTaskId, response.target?.sessionTaskId)
    assert.equal(current.code, response.code)
    if (association.failure) {
      assert.equal(association.failure.modelCalled, observation.activated)
      assert.equal(association.failure.reason, response.discovery.association.failure.reason)
    }
    observation.reviewedCalled = association.failure?.modelCalled
    observation.stage = association.failure?.stage
    observation.verifiedReads = 0
    if (association.status === 'insufficient') {
      assert.deepEqual(association.candidateIds, response.discovery.association.candidateIds)
      for (const { request: read } of current.decision.next.filter(step => step.request?.action === 'memory_get')) {
        assert.equal(read.projectId, fixture.request?.projectId)
        const evidence = await service.operate(read)
        assert(evidence.content)
        assert.equal(evidence.id, read.evidenceId ?? read.sessionTaskId)
        const owner = request.input.candidates.find(row => row.candidateId === read.sessionTaskId)
        assert.equal(evidence.sourceSystem ?? evidence.source.citation.system, owner.sourceSystem)
        if (read.projectId) assert.equal(evidence.projectId, read.projectId)
        if (read.evidenceId) {
          assert(owner.matchedEvidence.some(hit => hit.evidenceId === read.evidenceId))
          assert.equal(evidence.source.citation.externalId, owner.sessionId)
          if (!read.projectId) assert(evidence.sessionTasks.some(task => task.id === read.sessionTaskId))
        } else {
          for (const hit of owner.matchedEvidence ?? []) {
            assert(evidence.messages.some(m => m.evidenceId === hit.evidenceId && m.owners.some(o => o.id === owner.candidateId)))
          }
        }
        observation.verifiedReads++
      }
    }
  } finally { await fixture.close() }
}
const outputLengths = {}
for (const version of ['control','candidate']) {
  const values = observations.filter(r => r.version === version && r.received).map(r => r.outputChars)
  outputLengths[version] = values.length ? { count: values.length, mean: mean(values), p50: quantile(values, .5),
    p95: quantile(values, .95), max: Math.max(...values) } : null
}
writeFileSync(output, JSON.stringify({ outputLengths, scope: 'Offline replay of recorded responses. No new attempts. Read checks excluded from live costs.',
  rawHash: digest(raw), source, observations }, null, 2) + '\n', { flag: 'wx' })
console.log('Reviewed', observations.length, 'rows,', observations.filter(row => row.version === 'candidate').length, 'replayed')
