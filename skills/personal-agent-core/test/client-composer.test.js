import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const zh = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
const en = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8'))

test('memory graph uses only queried records and explicit relationship endpoints', () => {
  const start = client.indexOf('function memoryGraphData(')
  const end = client.indexOf('\n    function MemoryGraph(', start)
  const memoryGraphData = runInNewContext(`(${client.slice(start, end)})`)
  const graph = memoryGraphData([
    { type: 'entity', id: 'entity-1', name: 'Workspace' },
    { type: 'relation', id: 'edge-1', fromKind: 'entity', fromId: 'entity-1', from: 'Workspace', toKind: 'task', toId: 'task-1', to: 'Review', relation: 'owns' },
    { type: 'relation', id: 'edge-unlinked', fromKind: 'entity', fromId: 'entity-1', relation: 'unknown' },
    { type: 'unrecognized', id: 'ignored', name: 'Not a memory record' },
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(graph.edges.map(edge => [edge.from, edge.to, edge.label]))), [['entity:entity-1', 'task:task-1', 'owns']])
  assert.deepEqual(JSON.parse(JSON.stringify(graph.nodes.map(node => node.key).sort())), ['entity:entity-1', 'task:task-1'])
})

function assistantHost(ctx, canonical = { sessionId: 'existing-assistant', agentPreset: 'standard' }) {
  const start = client.indexOf('function createAssistantSessionHost(')
  const end = client.indexOf('\n    function formatDate(', start)
  const createHost = runInNewContext(`(${client.slice(start, end)})`, {
    fetch: async () => { if (canonical instanceof Error) throw canonical; return canonical },
    remoteValue: result => { if (!result.ok) throw new Error(result.error.message); return result.value },
    responseJson: async value => value,
  })
  return createHost(ctx, value => value)
}

test('opening the assistant uses the Host target and coalesces repeated acquisition', async () => {
  let retains = 0, releases = 0
  const canonical = {sessionId:'existing-assistant',agentPreset:'standard'}
  const host = assistantHost({sessions:{retain(id) { retains++; return {id,ready:Promise.resolve(),release(){releases++}} }}}, canonical)
  const first = host.ensure()
  assert.equal(host.ensure(), first)
  assert.equal((await first).id,'existing-assistant')
  await host.ensure()
  assert.equal(retains,1)
  assert.equal((await host.ensure()).id,'existing-assistant')
  assert.equal(releases,0)
  host.dispose()
  assert.equal(releases,1)
})

test('Host restoration failures remain visible before mounting a conversation', async () => {
  const host = assistantHost({sessions:{retain(){assert.fail('must stop before mounting')}}},new Error('restore failed'))
  assert.equal(await host.ensure(),null)
  assert.equal(host.getSnapshot().error,'restore failed')
  host.dispose()
})

test('a nonstandard target is rejected without creating a successor', async () => {
  const host = assistantHost({sessions:{retain(){assert.fail('must not mount a nonstandard target')}}},{sessionId:'old-creator',agentPreset:'cordis'})
  assert.equal(await host.ensure(),null)
  assert.equal(host.getSnapshot().error,'contextUnavailable')
  host.dispose()
})

test('an unreadable assistant target does not create a replacement session', async () => {
  const host = assistantHost({
    sessions: { create() { assert.fail('a read failure must not replace the target') } },
  }, new Error('target unavailable'))
  try {
    assert.equal(await host.ensure(), null)
    assert.equal(host.getSnapshot().error, 'target unavailable')
  } finally { host.dispose() }
})

test('client hosts one durable native assistant conversation inside the assistant panel', () => {
  assert.match(client, /inject: \['slots', 'locale', 'layout', 'sessions', 'workspaces', 'uiWorkspace'\]/)
  assert.match(client, /fetch\('\/api\/personal-agent\/session'/)
  assert.match(client, /canonical\.agentPreset === 'standard' \? canonical\.sessionId : null/)
  assert.match(client, /if \(pending\) return pending/)
  assert.match(client, /ctx\.sessions\.retain\(sessionId, \{ source: 'personalAssistantMain' \}\)/)
  assert.doesNotMatch(client, /ctx\.uiWorkspace\.openSession\(reference\.binding\.session\.sessionId\)/)
  assert.match(client, /children: \{ 'personal-agent-core\.conversation': \{ kind: 'single', scope: 'session' \} \}/)
  assert.doesNotMatch(client, /FixedAssistantConversationView|AssistantConversationPanel|pac-main-toolbar/)
  assert.doesNotMatch(client, /selectPanel\?\.\(null\)|selectPanel\(null\)/)
  assert.doesNotMatch(client.slice(client.indexOf('function AssistantMain('), client.indexOf('function installAssistantContextVisibility(')), /store\.closeSidebar\(\)/)
  assert.doesNotMatch(client.slice(client.indexOf('function AssistantMain')), /h\('textarea'/)
  assert.doesNotMatch(client, /session\.prompt\(/)
  assert.doesNotMatch(client, /pac-composer|pac-textarea|pac-send/)
  const assistantStart = client.indexOf('function AssistantMain(')
  const assistantEnd = client.indexOf('\n    function installAssistantContextVisibility', assistantStart)
  assert.doesNotMatch(client.slice(assistantStart, assistantEnd), /h\('select'/)
  assert.match(client, /ctx\.slots\.inject\('conversation\.input\.dock'/)
  assert.match(client, /data-pac-assistant-session/)
  assert.match(client, /data-context-source/)
  assert.match(client, /data-context-injection-body/)
  assert.match(client, /data-pac-hidden-context/)
  assert.match(client, /installAssistantContextVisibility\(\)/)
  assert.match(client, /button\[class\*="_workspace"\]\[aria-haspopup="menu"\]\{display:none\}/)
  assert.doesNotMatch(client, /ctx\.slots\.inject\('conversation\.composer'/)
  assert.doesNotMatch(client, /\/api\/personal-agent\/operate/)
})

test('assistant page binds its retained session without changing ordinary navigation', async () => {
  const reference = { sessionId: 'private-main' }
  const state = { reference: null, loading: true, error: '' }
  const effects = []
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const start = client.indexOf('function AssistantMain(')
  const end = client.indexOf('\n    function AssistantConversation(', start)
  const AssistantMain = runInNewContext(`(${client.slice(start, end)})`, {
    window: {addEventListener(){},removeEventListener(){}}, document:{hidden:false},
    h, Button: 'button', React: { useSyncExternalStore: (_subscribe, snapshot) => snapshot(), useEffect: effect => effects.push(effect) },
  })
  let opens = 0
  const host = { subscribe() {}, getSnapshot: () => state, async ensure() { opens += 1; state.reference = reference; state.loading = false } }
  const SessionProvider = () => {}
  const props = { host, t: key => key, SessionProvider,
    ctx: { uiWorkspace: { openSession() { assert.fail('the assistant must stay in its own panel') } } },
    renderSlot: (name, owner) => ({ name, owner }),
  }
  assert.equal(AssistantMain(props).props.className, 'pac-launch')
  await effects.shift()()
  const view = AssistantMain(props)
  assert.equal(opens, 1)
  assert.equal(view.type, SessionProvider)
  assert.equal(view.props.session, reference)
  assert.equal(view.children[0].name, 'personal-agent-core.conversation')
  state.error = 'restore unavailable'
  const failed = AssistantMain(props)
  assert.equal(failed.children[0].props.role, 'alert')
  assert.match(failed.children[0].children[0], /restore unavailable/)
  assert.equal(failed.children[1].props.onClick, host.ensure)
})

test('assistant page keeps its title and actions around the shared native conversation', () => {
  const start = client.indexOf('function AssistantConversation(')
  const end = client.indexOf('\n    function installAssistantContextVisibility(', start)
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const TaskHeaderAction = () => {}
  const Conversation = runInNewContext(`(${client.slice(start, end)})`, { h, TaskHeaderAction })
  const nativeCalls = []
  const view = Conversation({ sessionId: 'private-main', store: {}, t: key => key,
    renderFactorySlot: (name, input) => { nativeCalls.push([name, JSON.parse(JSON.stringify(input))]); return 'native-conversation' },
  })
  assert.equal(view.props.className, 'pac-assistant-page')
  assert.equal(view.children[0].children[0].children[0], 'panel')
  assert.equal(view.children[0].children[1].props.sessionId, 'private-main')
  assert.deepEqual(nativeCalls, [['conversation.content', { variant: 'embedded', phase: 'active', hero: false }]])
})

test('client mounts a task-only dashboard in the non-conflicting shell overlay', () => {
  assert.match(client, /@deepseek-ai\/dsh-client-ui-primitives/)
  assert.match(client, /const Glyph =/)
  assert.match(client, /panel: IconPanelLeftOutlineRegular/)
  assert.match(client, /checklist: IconChecklistOutlineRegular/)
  assert.doesNotMatch(client, /IconSendOutlineRegular/)
  assert.doesNotMatch(client, /h\('svg'/)
  assert.doesNotMatch(client, /function Icon\(/)
  assert.match(client, /ctx\.slots\.inject\('shell\.overlay'/)
  assert.match(client, /name: 'shell\.overlay', id: `\$\{PANEL\}\.tasks`/)
  assert.doesNotMatch(client, /name: 'shell\.overlay', key:/)
  assert.match(client, /ctx\.layout\?\.openRightbar\?\.\(true, false\)/)
  assert.match(client, /ctx\.layout\?\.closeRightbar\?\.\(\)/)
  assert.match(client, /\/api\/personal-agent\/dashboard/)
  assert.match(client, /\/api\/personal-agent\/task\?id=\$\{encodeURIComponent\(id\)\}/)
  assert.match(client, /tasks\?\.active/)
  assert.match(client, /tasks\?\.completed/)
  assert.match(client, /pac-codex-dot/)
  assert.doesNotMatch(client, /payload\.executions/)
  assert.doesNotMatch(client, /payload\.children/)
  assert.doesNotMatch(client, /detail\?\.routes/)
  assert.doesNotMatch(client, /t\('execution'\)/)
  assert.doesNotMatch(client, /schemaVersion/)
  assert.doesNotMatch(client, /outboxUncertain/)
  assert.doesNotMatch(client, /recoveryHolds/)
  assert.doesNotMatch(client, /evidence records/i)
})

test('client registers navigation and an assistant-only native header action', () => {
  assert.match(client, /name: 'main', key: PANEL, locale: NS/)
  assert.match(client, /name: 'sidebar\.panellist', id: PANEL, order: 25/)
  assert.match(client, /ctx\.slots\.inject\('conversation\.session\.header\.actions'/)
  assert.match(client, /name: 'conversation\.session\.header\.actions', id: `\$\{PANEL\}\.tasks`, order: 70/)
  assert.match(client, /\/api\/personal-agent\/session\?id=\$\{encodeURIComponent\(sessionId\)\}/)
  assert.match(client, /if \(!assistant\) return null/)
  assert.match(client, /label: \(\) => t\('panel'\)/)
  assert.match(client, /h\(Glyph, \{ name: 'panel'/)
  assert.match(client, /ctx\.slots\.inject\('settings\.section'/)
  assert.match(client, /id: PANEL, order: 40, label: \(\) => t\('settingsNav'\)/)
  assert.doesNotMatch(client.slice(client.indexOf('function SettingsSection('), client.indexOf('\n    function memoryGraphData(')), /MemoryBrowser/)
  assert.match(client, /name: 'shell\.overlay', id: `\$\{PANEL\}\.memory`/)
  assert.match(client, /'aria-modal': 'true'/)
  assert.match(client, /event\.key === 'Escape'/)
  assert.match(client, /video\.pause\(\)/)
  assert.match(client, /starmap_bg\.mp4/)
  assert.match(client, /ctx\.layout\?\.openRightbar\?\.\(true, true\)/)
  assert.match(client, /fetch\('\/api\/personal-agent\/settings'/)
  assert.match(client, /\/api\/personal-agent\/settings\/codex-history/)
  assert.match(client, /disabled: busy \|\| saving, label: t\('codexWorkerEnabled'/)
  for (const locale of [zh, en]) {
    assert.equal(locale.workerDsh, 'DSH worker')
    assert.equal(locale.workerCodex, 'Codex worker')
    assert.equal(typeof locale.settingsLocateInvalid, 'string')
    assert.equal(typeof locale.settingsClearInvalid, 'string')
    assert.equal(typeof locale.codexEnabling, 'string')
    assert.equal(typeof locale.codexDisabling, 'string')
  }
})

const settingUnitsStart = client.indexOf('const settingUnits = Object.freeze(')
const settingUnitsEnd = client.indexOf('\n\n    /** Keep structured drafts', settingUnitsStart)
const clientSettingUnits = runInNewContext(`${client.slice(settingUnitsStart, settingUnitsEnd)}; settingUnits`)

function settingsDraft() {
  return {
    codexWorkerEnabled: false, codexHistoryEnabled: false, historyStartupSyncEnabled: true, historyPeriodicSyncEnabled: true, importIntervalMs: 900000,
    historyBatchSize: 32, historyBatchMs: 8, historyReadBytes: 8388608, maxImportFileBytes: 67108864,
    maxHistoryRecordBytes: 67108864, inboxRetryEnabled: true, inboxRetryIntervalMs: 30000, inboxBatchSize: 100, inboxRetryLimit: 5,
    inboxRetryBudgetMs: 100, backupEnabled: true, backupIntervalMs: 86400000, backupRetention: 14, memoryExtractionEnabled: true, memorySearchIncludeCandidates: false,
    memorySearchDefaultLimit: 20, memorySearchMaxLimit: 100,
    memoryExtractionIntervalMs: 300000, memoryExtractionBatchSize: 12, memoryExtractionRetryLimit: 3, memoryExtractionBudgetMs: 600000,
    cleanupEnabled: true, cleanupIntervalMs: 86400000, semanticRoutingEnabled: true, taskAssociationBudgetMs: 120000,
    taskAssociationInputChars: 48000, taskAssociationOutputChars: 12000, taskAssociationModelPolicy: '',
    memoryExtractionInputChars: 48000, memoryExtractionOutputChars: 12000, memoryExtractionModelPolicy: '',
    workerEvidenceInputChars: 48000, workerResultOutputChars: 12000, dshWorkerEnabled: true, workerHeartbeatEnabled: true, dshWorkerPresets: ['standard'],
    defaultWorkerPriority: 'dsh_standard', workerBudgetMs: 1800000, routeResumeThreshold: 0.86, routeAmbiguityGap: 0.08,
    leaseTtlMs: 120000, workerHeartbeatMs: 30000, routeCandidateLimit: 50, workerModelPolicies: {}, workerCapabilities: {dsh_subagent: [],codex: []},
    modelPolicies: [],
  }
}

function settingsTestScope(React, overrides = {}) {
  const h = React.createElement
  return {
    React, h, settingUnits: clientSettingUnits, settingsToDraft: value => value, settingsFromDraft: value => value,
    analysisPolicies: ['memoryExtractionModelPolicy', 'taskAssociationModelPolicy'], codexSettingKeys: ['codexWorkerEnabled', 'codexHistoryEnabled'],
    settingsErrors: () => ({}), SettingsSelect: props => h('button', props),
    usePolicyEfforts: () => ({}), policyEffortQuery: () => '',
    SettingsIconAction: ({ label, disabled, onClick }) => h('button', { type: 'button', 'aria-label': label, disabled, onClick }, label),
    MainSessionControls: 'MainSessionControls', WechatControls: 'wechat-controls', Button: 'button', Switch: 'switch', Checkbox: 'checkbox', Menu: 'menu', Tooltip: 'tooltip',
    IconRefreshOutlineRegular: 'refresh', IconPlusOutlineRegular: 'plus', IconTrashOutlineRegular: 'trash',
    IconChevronDownOutlineRegular: 'down', IconChevronRightOutlineRegular: 'right',
    presetLabel: id => id, presetDescription: id => id, formatDate: () => '', requestSettings: async () => ({}), requestCodexToggle: async () => ({}),
    ...overrides,
  }
}

test('settings section renders native toggles and structured editors without JSON fields', () => {
  const start = client.indexOf('function SettingsSection(')
  const end = client.indexOf('\n    function memoryGraphData(', start)
  const snapshot = { status: { jobs: [], progress: {}, presets: ['standard', 'cordis', 'ptc', 'minimal'].map(id => ({ id })) }, draft: settingsDraft(), defaults: settingsDraft(), codexBusy: null, formErrors: {}, expanded: {}, saveState: 'idle' };
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useRef: current => ({ current }),
    useId: () => 'settings-test',
    useEffect() {},
  }
  const SettingsSection = runInNewContext(`(${client.slice(start, end)})`, {
    ...settingsTestScope(React),
  })
  const tree = SettingsSection({ t: value => value, settings: { getSnapshot: () => snapshot } })
  const nodes = []
  const visit = value => {
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (!value || typeof value !== 'object') return
    nodes.push(value)
    Object.values(value).forEach(visit)
  }
  visit(tree)
  const codexToggle = nodes.find(node => node.props?.label === 'codexWorkerEnabled')
  assert.ok(codexToggle)
  assert.equal(codexToggle.props.checked, false)
  const pathFields = nodes.filter(node => node.type === 'textarea')
  assert.equal(pathFields.length, 1)
  assert.equal(pathFields[0].props.id, 'settings-test-allowedWorkspaceRoots')
  assert.equal(pathFields[0].props.placeholder, 'allowedWorkspaceRootsPlaceholder')
  assert.ok(nodes.some(node => node.type === 'details'))
  const modules = nodes.filter(node => node.props?.className === 'pac-settings-group')
  assert.equal(modules.length, 9)
  assert.equal(modules.some(node => node.props.key === 'historySearchGroup'), false)
  assert.ok(modules.every(node => node.type === 'details' && node.props.open === false))
  const worker = modules.find(node => node.props.key === 'workerGroup')
  assert.doesNotMatch(JSON.stringify(worker), /routeResumeThreshold/)
  const dsh = nodes.find(node => node.type === 'details' && node.children?.[0]?.children?.includes('workerDsh'))
  const codex = nodes.find(node => node.type === 'details' && node.children?.[0]?.children?.includes('workerCodex'))
  assert.ok(JSON.stringify(worker).includes(JSON.stringify(dsh)))
  assert.ok(JSON.stringify(worker).includes(JSON.stringify(codex)))
  assert.match(JSON.stringify(dsh), /dshWorkerEnabled.*dshWorkerPresets/u)
  assert.match(JSON.stringify(codex), /codexHistoryEnabled.*inboxRetryIntervalMs.*codexPurge/u)
  assert.match(JSON.stringify(modules.find(node => node.props.key === 'memoryGroup')), /memoryExtractionModelPolicy/u)
  assert.match(JSON.stringify(modules.find(node => node.props.key === 'memoryGroup')), /memoryExtractionEnabled.*memorySearchIncludeCandidates/u)
  assert.match(JSON.stringify(modules.find(node => node.props.key === 'taskAssociationGroup')), /taskAssociationModelPolicy.*routeResumeThreshold/u)
  assert.equal(nodes.some(node => node.type === 'button' && node.children?.includes('settingsSave')), false)
  assert.equal(nodes.filter(node => node.type === 'checkbox').length, 4)
  assert.deepEqual(nodes.filter(node => node.props?.className === 'pac-settings-preset-description').map(node => node.children[0]), ['standard', 'cordis', 'ptc', 'minimal'])
  assert.equal(nodes.some(node => node.children?.includes('jobs') || node.props?.['aria-label'] === 'jobsRefresh'), false)
  assert.match(client.slice(start, end), /pac-settings-preset-list/)
})

test('settings can remove the last unavailable DSH preset while protecting the last available preset', () => {
  const start = client.indexOf('function SettingsSection(')
  const end = client.indexOf('\n    function memoryGraphData(', start)
  const snapshot = { status: { jobs: [], progress: {}, presets: [{ id: 'standard', broken: 'Preset no longer loads' }, { id: 'cordis' }] }, draft: { ...settingsDraft(), dshWorkerPresets: ['standard', 'cordis'] }, defaults: settingsDraft(), codexBusy: null, formErrors: {}, expanded: {}, saveState: 'idle' };
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    useRef: current => ({ current }),
    useId: () => 'settings-unavailable-test',
    useEffect() {},
  }
  const SettingsSection = runInNewContext(`(${client.slice(start, end)})`, settingsTestScope(React))
  const tree = SettingsSection({ t: value => value, settings: { getSnapshot: () => snapshot } })
  const nodes = []
  const visit = value => {
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (!value || typeof value !== 'object') return
    nodes.push(value)
    Object.values(value).forEach(visit)
  }
  visit(tree)
  const standard = nodes.find(node => node.type === 'checkbox' && node.props.label === 'standard')
  const cordis = nodes.find(node => node.type === 'checkbox' && node.props.label === 'cordis')
  assert.equal(standard.props.disabled, false)
  assert.equal(cordis.props.disabled, true)
})

test('settings draft serializes structured rules and model policies with normalized references', () => {
  const start = client.indexOf('const settingUnits = Object.freeze(')
  const end = client.indexOf('\n    async function requestSettings(', start)
  const helpers = runInNewContext(`(() => { ${client.slice(start, end)}; return { settingsToDraft, settingsFromDraft } })()`)
  const draft = helpers.settingsToDraft(settingsDraft())
  draft.importIntervalMs = 90
  draft.memoryExtractionModelPolicy = 'policy-0'
  draft.modelPolicies = [{ _key: 'policy-0', name: ' analysis ', provider: ' openai ', model: ' model-x ', effort: 'high' }]
  draft.workerModelPolicies = { dsh_standard: 'policy-0' }
  const normalized = JSON.parse(JSON.stringify(helpers.settingsFromDraft(draft)))
  assert.equal(normalized.importIntervalMs, 5400000)
  assert.equal(normalized.memoryExtractionModelPolicy, 'analysis')
  assert.equal(normalized.taskAssociationModelPolicy, null)
  assert.equal(normalized.modelPolicies.analysis.provider, 'openai')
  assert.equal(normalized.modelPolicies.analysis.model, 'model-x')
  assert.equal(normalized.workerModelPolicies.dsh_standard, 'analysis')
  assert.equal(Object.hasOwn(normalized, 'codexWorkerEnabled'), false)
  assert.equal(helpers.settingsToDraft({ ...normalized, importIntervalMs: 5400000 }).importIntervalMs, 90)
})

test('client manifest and locales expose the simplified assistant surface', () => {
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'))
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-workspace'))
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-api-session-controller'))
  assert.ok(packageJson.dsh.client.inject.includes('@deepseek-ai/dsh-api-workspace-controller'))
  for (const locale of [zh, en]) {
    assert.equal(typeof locale.openDashboard, 'string')
    assert.equal(typeof locale.activeTasks, 'string')
    assert.equal(typeof locale.completedTasks, 'string')
    assert.equal(typeof locale.workers, 'string')
    assert.equal(typeof locale.settingsTitle, 'string')
    assert.equal(typeof locale.backupEnabled, 'string')
    assert.equal(Object.hasOwn(locale, 'inputLabel'), false)
    assert.equal(Object.hasOwn(locale, 'inputPlaceholder'), false)
    assert.equal(Object.hasOwn(locale, 'send'), false)
    assert.equal(Object.hasOwn(locale, 'taskCreateError'), false)
    assert.equal(Object.hasOwn(locale, 'schema'), false)
    assert.equal(Object.hasOwn(locale, 'projects'), false)
    assert.equal(Object.hasOwn(locale, 'evidence'), false)
    assert.equal(Object.hasOwn(locale, 'execution'), false)
    assert.equal(Object.hasOwn(locale, 'effort'), false)
    assert.equal(Object.hasOwn(locale, 'workspace'), false)
  }
})

test('reset suspends a late old-session retain before mounting the replacement', async () => {
  const ready = Promise.withResolvers(), entered = Promise.withResolvers()
  const canonical = { sessionId: 'old', agentPreset: 'standard' }
  const released = [], retained = []
  const host = assistantHost({ sessions: { retain(id) { retained.push(id); entered.resolve(); return { id, ready: id === 'old' ? ready.promise : Promise.resolve(), release() { released.push(id) } } } } }, canonical)
  const loading = host.ensure()
  await entered.promise
  host.suspend()
  canonical.sessionId = 'new'
  const resumed = host.resume()
  ready.resolve()
  assert.equal(await loading, null)
  assert.equal((await resumed).id, 'new')
  assert.deepEqual(retained, ['old', 'new'])
  assert.deepEqual(released, ['old'])
  assert.equal(host.getSnapshot().reference.id, 'new')
  host.dispose()
  assert.deepEqual(released, ['old', 'new'])
})
