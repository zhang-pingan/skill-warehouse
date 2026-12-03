/** Paired real association checks on sparse lexical pages; no worker dispatch or personal data. */
import { readFileSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import path from 'node:path'
import { createFixture, sourceManifest, digest } from './fixture.js'
import { startHarness } from './run-harness.js'
const [control, candidate, configFile, output] = process.argv.slice(2)
const config = JSON.parse(readFileSync(configFile, 'utf8'))
const cases = [
  { id: 'release', query: 'northstar schedule deployment', objective: 'Continue Northstar release readiness; confirm its Friday launch.',
    title: 'Northstar readiness', goal: 'Prepare release readiness', text: 'Northstar launches on Friday.', common: 'schedule', noise: 'Review monthly meeting schedule' },
  { id: 'recovery', query: '雪松 时间 验收', objective: '继续雪松服务的备份恢复工作，核实回滚演练结果。',
    title: '雪松恢复核对', goal: '核实备份可恢复并完成回滚演练', text: '雪松服务的备份可恢复，回滚演练通过。', common: '时间', noise: '调整例会时间安排' },
]
const corpus = { datasetId: 'r023-association-v1', synthetic: true, families: cases.map(item => {
  const sessions = [], sessionTasks = []
  for (let i = 0; i < 25; i++) {
    const target = i === 0, id = item.id + '-' + (target ? 'target' : 'noise-' + i), mid = id + '-message'
    sessions.push({ id, title: target ? item.title : 'Schedule records', sourceSystem: item.id === 'release' ? 'codex' : 'dsh', messages: [{ id: mid,
      text: target ? item.text : item.noise + ': ' + item.common, role: 'user', createdAt: target ? '2026-08-01T00:00:00Z' : '2026-10-01T00:00:00Z' }] })
    sessionTasks.push({ id, sessionId: id, title: target ? item.title : 'Schedule records', objective: target ? item.goal : item.noise,
      summary: target ? item.text : item.noise, status: 'open', sourceMessageIds: [mid] })
  }
  return { id: item.id, sessions, sessionTasks, memories: [] }
}) }
mkdirSync(output, { recursive: true })
const manifest = { source: [control,candidate].map(sourceManifest), selection: { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort },
  datasetSha256: digest(JSON.stringify(corpus)), cases, repeats: 3, limit: 1, budgetMs: 120000, maxInputChars: 100000,
  success: 'Top actual discovery-page candidate is the target and real managed analysis accepts it above the unchanged resume threshold.',
  scope: 'Two synthetic topics and three repetitions are descriptive integration checks, not independent general-quality confirmation.' }
writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
const harness = await startHarness({ ...config, root: path.resolve(output, 'native-root') })
const rows = [], fixtures = []
try {
  const variants = {}
  for (const [version, source] of [['control', control], ['candidate', candidate]]) {
    const f = await createFixture(corpus, { source })
    fixtures.push(f)
    f.service.config = { ...f.service.config, semanticRoutingEnabled: true }
    f.service.context = { sessionController: {}, agentDefaultModel: { currentSelection: () => harness.selection } }
    variants[version] = f
  }
  for (let repeat = 0; repeat < 3; repeat++) for (const version of repeat % 2 ? ['candidate','control'] : ['control','candidate']) for (const item of cases) {
    const f = variants[version], measurements = []
    f.service.analysisRuns.run = async request => { const result = await harness.infer(request); measurements.push(result); return result }
    const start = performance.now()
    let response, error
    try { response = await f.service.semanticCandidates({ query: item.query, objective: item.objective, projectId: f.maps.projects.get(item.id), limit: 1 }) }
    catch (failure) { error = { message: failure.message, code: failure.code, measurement: failure.measurement } }
    const best = response?.candidates?.find(row => row.objectiveCompatible && row.associationConfidence >= f.service.config.routeResumeThreshold)
    const row = { version, repeat, id: item.id, success: Number(!error && best?.sessionTaskId === item.id + '-target'),
      ms: performance.now() - start, response, error, measurements }
    rows.push(row)
    appendFileSync(path.join(output, 'model.jsonl'), JSON.stringify(row) + '\n')
    console.log(JSON.stringify({ version, repeat, id: item.id, success: row.success, ms: row.ms, error }))
  }
} finally { for (const f of fixtures) await f.close(); await harness.close() }
writeFileSync(path.join(output, 'summary.json'), JSON.stringify({ groups: Object.fromEntries(['control','candidate'].map(version => {
  const group = rows.filter(row => row.version === version)
  return [version, { success: group.reduce((sum,row) => sum + row.success, 0), runs: group.length, errors: group.filter(row => row.error).length }]
})), sourceUnchanged: [control,candidate].every((source,i) => sourceManifest(source).sha256 === manifest.source[i].sha256) }, null, 2) + '\n', { flag: 'wx' })
