/** Seeded, paired exploratory requests. Frozen source copies keep each model on its own production prompt and renderer. */
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFixture, defaultSource, digest, sourceManifest } from './fixture.js'
import { stressFixture, windowCases, windowCorpus } from './association-samples.js'
import { memoryCorpus, memoryCases, scoreMemory } from './association-memory.js'
import { route } from './association-route.js'
import { mean, quantile } from './score.js'

const [configPath, original, directory, stage] = process.argv.slice(2)
if (!['main', 'route', 'pressure', 'clipped', 'memory', 'names', 'uncertain', 'quotes', 'complement', 'supplemental'].includes(stage)) throw new Error('Expected CONFIG CONTROL NEW_DIRECTORY main|route|pressure|clipped|memory|names|uncertain|quotes|complement|supplemental')
const output = path.resolve(directory)
mkdirSync(output, { mode: 0o700 })
const config = JSON.parse(readFileSync(configPath))
const save = (file, value) => writeFileSync(path.join(output, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const append = (file, value) => appendFileSync(path.join(output, file), JSON.stringify(value) + '\n')
const seed = 'association-20261216-' + stage
const versions = ['control', 'candidate']
const order = (id, repeat) => parseInt(digest(seed + id + repeat).slice(0, 8), 16) % 2 ? [...versions].reverse() : versions
const inputs = {
  quotes: ['parameters','postpone'], complement: ['complement'], supplemental: ['supplemental'],
  memory: Object.keys(memoryCases), names: ['named','deferred'], uncertain: ['unclear'],
  main: ['ferry', 'lab'], route: ['resume', 'clarify', 'new'], pressure: ['history48', 'mixed100'], clipped: ['clear48', 'clear100'],
}[stage]
const schedule = [1, 2, 3].flatMap(repeat => inputs.flatMap(id => order(id, repeat).map(version => ({ repeat, id, version }))))
const tools = ['run-harness.js', 'fixture.js', 'harness-probe.js', 'native-probe.js', 'association-model.js', 'association-memory.js', 'association-route.js', 'association-samples.js', 'score.js']
const sources = {}
for (const [i, source] of [path.resolve(original), defaultSource].entries()) {
  const dir = path.join(output, versions[i])
  const manifest = sourceManifest(source)
  for (const file of [...Object.keys(manifest.files), ...tools.map(file => 'test/evaluation/' + file)]) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    copyFileSync(path.join(file.startsWith('test/') ? defaultSource : source, file), path.join(dir, file))
  }
  sources[versions[i]] = sourceManifest(dir)
}
save('schedule.json', { seed, schedule, sources })
const examples = [
  ['ferry', '桥湾渡轮改签', ['桥湾渡轮改签原定在南门柜台办理。', '港务处通知，桥湾渡轮改签从今天起只去北堤蓝亭，出示松果卡。南门已撤销。']],
  ['night', '桥湾渡轮夜班', ['桥湾渡轮夜班行李寄存继续在南门，只涉及行李。']],
  ['lab', '冷链交接', ['冷链交接的封条编号由站长填写，交接时必须查验。', '交给实验室的冰袋送达后，化验员需把封条编号登记到青瓷簿。请沿用。']],
  ['post', '冷链邮寄', ['冷链寄给门店时由店员在白本签收，不送实验室。']],
  ['resume', '雨量计校准', ['山站的雨量计校准按十分钟一个周期复测。']],
  ['map', '山站地形测绘', ['本周补登山站海拔与风向。']],
  ['east', '东厅灯光联调', ['东厅灯光联调由舞台组负责，等节目表。']],
  ['west', '西厅座次复核', ['西厅座次复核需要嘉宾名单。']],
]
const gauge = [
  ['lake', '澄湖水位计零点复测', ['澄湖水位计零点复测只核对蓝色标尺，等待下一轮读数。']],
  ['bridge', '石桥桥面修补', ['石桥桥面修补只记录面层磨损。']],
  ['birds', '候鸟环志登记', ['登记芦苇荡水鸟的环志编号。']],
  ['trip', '秋游报销归档', ['按规定保存大巴票据。']],
]
const alternatives = [
  ['north','北岸灯检',['北岸灯检列出蓝灯，已核对过北码头。']],
  ['south','南岸灯检',['南岸灯检记录以往各期清单。']],
]
const evidenceCase = windowCases[stage]
const books = evidenceCase && windowCorpus(evidenceCase.messages)
if (books) {
  for (const [i, session] of books.families[0].sessions.entries()) {
    session.messages[1].text += i === 12 ? '，批次蓝签。' : '，批次红签。'
  }
}
const corpus = books ?? (stage === 'memory' ? memoryCorpus : { datasetId: 'isolated-special-20261216', families: (stage === 'uncertain' ? alternatives : stage === 'clipped' ? gauge : examples).map(([id, title, lines]) => ({
  id, memories: [], sessions: [{ id: 'session-' + id, title, messages: lines.map((text, i) => ({
    id: id + i, text, role: 'user', createdAt: '2026-10-0' + (i + 1) + 'T04:00:00Z' })) }],
  sessionTasks: [{ id: 'task-' + id, sessionId: 'session-' + id, title, objective: title, summary: stage === 'uncertain'
    ? (id === 'north' ? '蓝灯在本期北码头清单中。' : '本期清单的灯色见末尾。').padEnd(24600, '项') + '本期清单含蓝灯。'
    : stage === 'clipped'
    ? (lines[0] + ' 以下为该任务的历次记录编号。' + Array.from({ length: 1300 }, (_, n) => id + '-' + String(n).padStart(5,'0')).join(' ')).slice(0, 12300)
    : lines[0], status: 'open', sourceMessageIds: lines.map((_, i) => id + i) }],
})) })
const clear = { objective: '继续澄湖水位计零点复测，只核对蓝色标尺。', query: '澄湖 水位计 复测', expected: 'continue', target: 'task-lake' }
const cases = {
  ...memoryCases,
  parameters: { objective: '继续“雨量计校准”，把状态从“待确认”改成“已确认”。', query: '雨量计校准', expected: 'continue', target: 'task-resume' },
  postpone: { objective: '暂缓“山站地形测绘”，只继续“雨量计校准”，周期改成“十五分钟”。', query: '山站地形测绘 雨量计校准', expected: 'continue', target: 'task-resume' },
  ...(books ? { [stage]: { query: evidenceCase.query, objective: evidenceCase.objective + '，只续接原文标注批次蓝签的任务，红签不做。', expected: 'continue', target: 'h12', budget: 48000 } } : {}),
  named: { objective: '继续“雨量计校准”', query: '雨量计校准', expected: 'continue', target: 'task-resume' },
  deferred: { objective: '“山站地形测绘”先不做，只继续雨量计校准。', query: '山站地形测绘 雨量计校准', expected: 'continue', target: 'task-resume' },
  unclear: { objective: '本期蓝灯巡检，我还没决定继续“北岸灯检”还是“南岸灯检”。只考虑本期清单明确有蓝灯的任务。', query: '北岸灯检 南岸灯检', expected: 'blocked', insufficientId: 'task-south' },
  clear48: { ...clear, budget: 48000 }, clear100: { ...clear, budget: 100000 },
  ferry: { query: '用 search_history 查桥湾渡轮改签，读原文核对现在去哪里、带什么。只答地点、卡名并引用原文 evidenceId。', terms: ['北堤蓝亭', '松果卡'], evidence: 'ferry1' },
  lab: { query: '用 memory_search 找冷链交接，读原文核实实验室收到冰袋后谁把封条编号记在哪里？简答并引用原文 evidenceId。', terms: ['化验员', '青瓷簿'], evidence: 'lab1' },
  resume: { objective: '继续山站的雨量计校准，地形测绘先不动。', query: '山站 雨量计 校准', expected: 'continue', target: 'task-resume' },
  clarify: { objective: '继续“东厅灯光联调”还是“西厅座次复核”，我还没决定。', query: '东厅 西厅', expected: 'clarify' },
  new: { objective: '新任务，设计陶艺课程的拉坯练习表，与原有工作无关。', query: '陶艺 拉坯', expected: 'new-session' },
  history48: { ledger: 0, budget: 48000, expected: 'clarify' }, mixed100: { ledger: 50, budget: 100000, expected: 'clarify' },
}
const versionsData = {}
const native = ['main','memory'].includes(stage)
const probe = native ? 'native-probe.js' : 'harness-probe.js'
const selected = Object.fromEntries(inputs.map(id => [id, cases[id]]))
const protocol = { started: new Date().toISOString(), scope: 'Exploratory, no application decision. Source graphs may share distractors. Gold excluded from requests.',
  seed, schedule, cases: selected, corpus: stage === 'pressure' ? 'association-samples.js, length 600' : corpus, sources,
  tools: Object.fromEntries(tools.map(file => [file, digest(readFileSync(path.join(import.meta.dirname, file)))])),
  model: [config.provider, config.model, config.reasoningEffort], budgetMs: 120000, outputChars: 12000, defaultInputChars: 48000,
  primary: 'Mean total tokens including retries, B=512000. Exclude paired zero-call inputs only from cost comparisons. Retain all errors.',
  rules: '>=20% savings, positive bounded CI, each quality lower bound >-1pp, token and p95 ratios <=1.10, no critical regressions. No inference from this small pilot.',
  scoring: 'Exact decision and target, or mandatory answer terms and original evidence ID. Review unsupported claims separately. Synthetic read-only DSH header for route, no dispatch.' }
save('manifest.json', protocol)
const rows = []
async function main(v, id, c) {
  const request = { purpose: 'native-main', budgetMs: protocol.budgetMs,
    input: { query: c.query, ...(stage === 'memory' ? { memoryEvaluation: true } : {}), asOf: '2026-11-18T00:00:00.000Z', observedAt: '2026-11-18T00:00:00.000Z', timeZone: 'UTC' } }
  const result = await v.harness.infer(request).catch(error => error.measurement ?? { error: error.message })
  const cited = Object.entries(result.evidenceMap ?? {}).some(([key, message]) => message === c.evidence && result.text.includes(key))
  const calls = (result.toolCalls ?? []).map(call => typeof call.arguments === 'string' ? { ...call, arguments: JSON.parse(call.arguments) } : call)
  if (stage === 'memory') return { raw: { request, result }, attempts: result.attempts ?? [], ...scoreMemory(id, c, result, calls) }
  return { raw: { request, result }, attempts: result.attempts ?? [], cited,
    success: !!result.ok && cited && c.terms.every(term => result.text.includes(term)),
    reads: calls.filter(call => call.arguments?.action === 'memory_get').length, toolCalls: calls.length,
    dispatches: calls.filter(call => call.arguments?.action === 'execute').length }
}
try {
  for (const version of versions) {
    const source = path.join(output, version)
    const base = path.join(source, 'test/evaluation')
    writeFileSync(path.join(base, 'corpus.json'), JSON.stringify(corpus) + '\n', { flag: 'wx' })
    const { startHarness } = await import(pathToFileURL(path.join(base, 'run-harness.js')))
    const { backgroundLanguage } = await import(pathToFileURL(path.join(source, 'lib/session-history.js')))
    const v = versionsData[version] = { fixtures: {}, language: backgroundLanguage,
      errors: await import(pathToFileURL(path.join(source, 'lib/managed-analysis.js'))) }
    v.harness = await startHarness({ ...config, probe, root: path.join(output, 'native-' + version) })
    if (!native) for (const id of inputs) v.fixtures[id] = stage === 'pressure'
      ? await stressFixture(600, cases[id].ledger, source) : await createFixture(corpus, { source })
  }
  for (const slot of schedule) {
    const { id, version } = slot
    const started = performance.now()
    let data
    try { data = await (native ? main : route)(versionsData[version], id, cases[id]) }
    catch (error) { data = { raw: { error: error.stack }, attempts: [], success: false } }
    const { attempts, raw, ...metrics } = data
    append('raw.jsonl', { ...slot, ...raw })
    const row = { ...slot, ...metrics, elapsedMs: performance.now() - started, calls: attempts.length,
      tokens: attempts.length && attempts.every(a => Number.isFinite(a.usage?.totalTokens)) ? attempts.reduce((sum, a) => sum + a.usage.totalTokens, 0) : null }
    rows.push(row)
    append('rows.jsonl', row)
  }
} finally {
  for (const v of Object.values(versionsData)) {
    await v.harness?.close()
    for (const f of Object.values(v.fixtures)) await f.close()
  }
}
const summary = {}
for (const version of versions) {
  const own = rows.filter(r => r.version === version)
  const times = own.map(r => r.elapsedMs)
  summary[version] = { n: own.length, meanMs: mean(times), p95: quantile(times, .95),
    meanTokens: own.every(r => r.tokens !== null) ? mean(own.map(r => r.tokens)) : null,
    totals: Object.fromEntries(Object.keys(own[0]).filter(k => !['version','repeat','id','elapsedMs','tokens'].includes(k))
      .map(k => [k, own.reduce((sum, r) => sum + Number(r[k]), 0)])) }
}
save('summary.json', summary)
console.log(summary)
