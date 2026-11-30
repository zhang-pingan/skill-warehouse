import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { resolveConfig } from '../lib/config.js'
import { defaultRuntimeSettings, resolveRuntimeSettings } from '../lib/runtime-settings.js'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const helpers = client.slice(client.indexOf('const settingUnits = Object.freeze('), client.indexOf('    function presetLabel('))
const controller = client.slice(client.indexOf('    function createSettingsController('), client.indexOf('    async function requestMemory('))
const plain = value => JSON.parse(JSON.stringify(value))

function fixture(overrides = {}) {
  const defaults = defaultRuntimeSettings(resolveConfig())
  let saved = { ...defaults }, writes = [], codexWrites = [], timers = new Map(), sequence = 0
  const response = () => ({ settings: structuredClone(saved), defaults, presets: overrides.presets ?? ['standard', 'cordis', 'ptc', 'minimal'].map(id => ({ id })), jobs: [], progress: {} })
  const make = runInNewContext(`${helpers}\n${controller}\ncreateSettingsController`, {
    TextEncoder,
    setTimeout: fn => { const id = ++sequence; timers.set(id, fn); return id },
    clearTimeout: id => timers.delete(id),
    requestSettings: async (method, patch) => {
      if (method === 'PUT') {
        writes.push(plain(patch))
        await overrides.put?.(patch, writes.length)
        saved = resolveRuntimeSettings(plain(patch), saved)
      }
      return response()
    },
    requestCodexToggle: async (enabled, scope) => {
      codexWrites.push(enabled)
      await overrides.codex?.(enabled)
      saved = { ...saved, [scope === 'history' ? 'codexHistoryEnabled' : 'codexWorkerEnabled']: enabled }
      return response()
    },
  })
  return { store: make(key => key), writes, codexWrites, timers, saved: () => saved }
}

function barrier() { return Promise.withResolvers() }
async function settle(store) { await store.flush(); await store.flush() }

test('clearing the provider of a shared policy requires removing its DSH references first', async () => {
  const f = fixture()
  await f.store.load()
  const policy = { _key: 'shared', name: 'shared', provider: 'fixture', model: 'model' }
  f.store.edit({ modelPolicies: [policy], memoryExtractionModelPolicy: policy._key, workerModelPolicies: { codex: policy._key } }, true)
  await settle(f.store)
  f.store.edit({ modelPolicies: [{ ...policy, provider: '' }] }, true)
  await settle(f.store)
  assert.equal(f.store.getSnapshot().formErrors['policy-shared-provider'], 'settingsDshPolicyProviderRequired')
  assert.equal(f.saved().modelPolicies.shared.provider, 'fixture')
  f.store.edit({ memoryExtractionModelPolicy: '' }, true)
  await settle(f.store)
  assert.deepEqual(f.saved().modelPolicies.shared, { model: 'model' })
  assert.equal(f.saved().workerModelPolicies.codex, 'shared')
  await f.store.dispose()
})

test('blank and duplicate names never retarget other policy references', async () => {
  const f = fixture()
  await f.store.load()
  const alpha = { _key: 'first', name: 'alpha', provider: 'fixture', model: 'one' }
  const beta = { _key: 'second', name: 'beta', provider: 'fixture', model: 'two' }
  f.store.edit({ modelPolicies: [alpha, beta], memoryExtractionModelPolicy: alpha._key,
    taskAssociationModelPolicy: beta._key, workerModelPolicies: { dsh_cordis: alpha._key, codex: '' } }, true)
  await settle(f.store)
  f.store.edit({ modelPolicies: [{ ...alpha, name: '' }, beta] }, true)
  await settle(f.store)
  assert.equal(f.store.getSnapshot().formErrors['policy-first-name'], 'settingsRequired')
  f.store.edit({ modelPolicies: [{ ...alpha, name: ' beta ' }, beta] }, true)
  await settle(f.store)
  assert.equal(f.store.getSnapshot().formErrors['policy-first-name'], 'settingsPolicyNameDuplicate')
  assert.equal(f.store.getSnapshot().formErrors['policy-second-name'], 'settingsPolicyNameDuplicate')
  assert.equal(f.writes.length, 1)
  const remote = { _key: 'third', name: 'remote', model: 'three' }
  f.store.edit({ modelPolicies: [{ ...alpha, name: 'gamma' }, beta, remote] }, true)
  await settle(f.store)
  assert.equal(f.saved().memoryExtractionModelPolicy, 'gamma')
  assert.equal(f.saved().taskAssociationModelPolicy, 'beta')
  assert.deepEqual(f.saved().workerModelPolicies, { dsh_cordis: 'gamma', codex: '' })
  assert.deepEqual(f.saved().modelPolicies.remote, { model: 'three' })
  await f.store.dispose()
})

test('switches apply only their changed field and pending edits survive page subscriptions', async () => {
  const f = fixture(); await f.store.load()
  const unsubscribe = f.store.subscribe(() => {})
  f.store.edit({ backupEnabled: false }, true)
  await settle(f.store)
  assert.deepEqual(f.writes, [{ backupEnabled: false }])
  assert.equal(f.store.getSnapshot().saveState, 'saved')
  f.store.edit({ hotHistoryDays: 45 })
  unsubscribe()
  await f.store.flush()
  assert.equal(f.saved().hotHistoryDays, 45)
  assert.equal(f.timers.size, 0)
  await f.store.dispose()
})

test('background extraction controls persist the settings toggle and preserve unrelated drafts', async () => {
  const f = fixture()
  const signal = new AbortController().signal
  await f.store.setAutomaticExtraction(false, signal)
  await f.store.load()
  assert.equal(f.store.getSnapshot().draft.memoryExtractionEnabled, false)

  f.store.edit({ modelPolicies: [{ _key: 'draft', name: '', provider: '', model: '' }] })
  await f.store.setAutomaticExtraction(true, signal)
  await settle(f.store)
  assert.deepEqual(f.writes, [{ memoryExtractionEnabled: false }, { memoryExtractionEnabled: true }])
  assert.equal(f.store.getSnapshot().draft.memoryExtractionEnabled, true)
  assert.equal(f.store.getSnapshot().draft.modelPolicies[0]._key, 'draft')
  await f.store.dispose()
})

test('an in-flight write cannot replace a newer edit and writes remain serial', async () => {
  const started = barrier(), release = barrier()
  const f = fixture({ put: async (_, count) => { if (count === 1) { started.resolve(); await release.promise } } })
  await f.store.load()
  f.store.edit({ backupEnabled: false }, true)
  await started.promise
  f.store.edit({ backupEnabled: true, hotHistoryDays: 50 }, true)
  assert.equal(f.writes.length, 1)
  release.resolve()
  await settle(f.store)
  assert.deepEqual(f.writes, [{ backupEnabled: false }, { backupEnabled: true, hotHistoryDays: 50 }])
  assert.equal(f.store.getSnapshot().draft.hotHistoryDays, 50)
  assert.equal(f.saved().backupEnabled, true)
  await f.store.dispose()
})

test('unfinished numeric and model policy edits stay visible while unrelated valid changes apply', async () => {
  const f = fixture(); await f.store.load()
  f.store.edit({ hotHistoryDays: '', modelPolicies: [{ _key: 'new', name: 'analysis', provider: '', model: '' }] })
  f.store.edit({ backupEnabled: false }, true)
  await settle(f.store)
  assert.deepEqual(f.writes, [{ backupEnabled: false }])
  assert.equal(f.store.getSnapshot().saveState, 'invalid')
  assert.equal(f.store.getSnapshot().draft.hotHistoryDays, '')
  assert.ok(f.store.getSnapshot().formErrors['policy-new-model'])
  f.store.edit({ hotHistoryDays: 40, modelPolicies: [{ _key: 'new', name: 'analysis', provider: '', model: 'model', effort: '' }] })
  await settle(f.store)
  assert.equal(f.saved().modelPolicies.analysis.model, 'model')
  assert.equal(f.saved().modelPolicies.analysis.provider, undefined)
  assert.equal(f.saved().hotHistoryDays, 40)
  await f.store.dispose()
})

test('coupled heartbeat settings apply atomically after the pair becomes valid', async () => {
  const f = fixture(); await f.store.load()
  f.store.edit({ workerHeartbeatMs: 150 })
  await f.store.flush()
  assert.equal(f.writes.length, 0)
  assert.ok(f.store.getSnapshot().formErrors.workerHeartbeatMs)
  f.store.edit({ leaseTtlMs: 400 })
  await settle(f.store)
  assert.deepEqual(f.writes, [{ leaseTtlMs: 400000, workerHeartbeatMs: 150000 }])
  await f.store.dispose()
})

test('locating prioritizes the latest invalid edit, and clearing restores only blocked settings', async () => {
  const f = fixture(); await f.store.load()
  f.store.edit({ hotHistoryDays: '' })
  f.store.edit({ modelPolicies: [{ _key: 'blank', name: '', provider: '', model: '' }] }, false, 'policy-blank-model')
  f.store.edit({ backupEnabled: false }, true)
  await settle(f.store)
  assert.equal(f.store.getSnapshot().saveState, 'invalid')
  assert.deepEqual(plain(f.store.invalidFields()), ['policy-blank-model', 'policy-blank-name', 'hotHistoryDays'])

  f.store.edit({ workerHeartbeatMs: 150 })
  f.store.clearInvalid()
  await settle(f.store)
  assert.equal(f.store.getSnapshot().saveState, 'saved')
  assert.deepEqual(plain(f.store.invalidFields()), [])
  assert.equal(f.store.getSnapshot().draft.workerHeartbeatMs, 30)
  assert.equal(f.store.getSnapshot().draft.hotHistoryDays, 90)
  assert.deepEqual(plain(f.store.getSnapshot().draft.modelPolicies), [])
  assert.deepEqual(f.writes, [{ backupEnabled: false }])
  await f.store.dispose()
})

test('default priority and allowed presets apply atomically', async () => {
  const f=fixture();await f.store.load()
  f.store.edit({dshWorkerPresets:['cordis'],defaultWorkerPriority:'dsh_cordis'},true)
  await settle(f.store)
  assert.equal(f.writes.length,1)
  assert.deepEqual(f.saved().dshWorkerPresets,['cordis'])
  assert.equal(f.saved().defaultWorkerPriority,'dsh_cordis')
  await f.store.dispose()
})

test('failed saves keep the draft and stop until an explicit retry', async () => {
  const f = fixture({ put: (_, count) => { if (count === 1) throw new Error('offline') } })
  await f.store.load()
  f.store.edit({ backupEnabled: false })
  await f.store.flush()
  assert.equal(f.store.getSnapshot().saveState, 'error')
  assert.equal(f.store.getSnapshot().error, 'offline')
  assert.equal(f.store.getSnapshot().draft.backupEnabled, false)
  assert.equal(f.writes.length, 1)
  assert.equal(f.timers.size, 0)
  await settle(f.store)
  assert.equal(f.saved().backupEnabled, false)
  assert.equal(f.store.getSnapshot().error, '')
  await f.store.dispose()
})

test('Codex uses its dedicated endpoint and teardown waits for the accepted operation', async () => {
  const started = barrier(), release = barrier()
  const f = fixture({ codex: async () => { started.resolve(); await release.promise } })
  await f.store.load()
  const operation = f.store.toggleCodex(true)
  await started.promise
  assert.equal(f.store.getSnapshot().codexBusy, 'codexEnabling')
  assert.equal(f.store.getSnapshot().draft.codexWorkerEnabled, false)
  await f.store.toggleCodex(true)
  assert.deepEqual(f.codexWrites, [true])
  let disposed = false
  const teardown = f.store.dispose().then(() => { disposed = true })
  await Promise.resolve()
  assert.equal(disposed, false)
  release.resolve(); await operation; await teardown
  assert.equal(f.saved().codexWorkerEnabled, true)
  assert.equal(f.writes.length, 0)
  assert.equal(f.timers.size, 0)
})

test('teardown flushes the pending debounce and refuses new edits', async () => {
  const started = barrier(), release = barrier()
  const f = fixture({ put: async () => { started.resolve(); await release.promise } })
  await f.store.load()
  f.store.edit({ hotHistoryDays: 55 })
  const teardown = f.store.dispose()
  await started.promise
  f.store.edit({ hotHistoryDays: 60 }, true)
  release.resolve(); await teardown
  assert.equal(f.saved().hotHistoryDays, 55)
  assert.equal(f.timers.size, 0)
})

test('an unavailable worker preset does not prevent changing an unrelated setting', async () => {
  const f = fixture({ presets: [{ id: 'standard' }] }); await f.store.load()
  f.store.edit({ backupEnabled: false }, true)
  await settle(f.store)
  assert.deepEqual(f.writes, [{ backupEnabled: false }])
  await f.store.dispose()
})

test('Codex priority is rejected while Codex is disabled', async () => {
  const f=fixture();await f.store.load()
  f.store.edit({defaultWorkerPriority:'codex'},true)
  await settle(f.store)
  assert.equal(f.writes.length,0)
  assert.equal(f.store.getSnapshot().saveState,'invalid')
  await f.store.dispose()
})

test('conversation names autosave while empty and over-budget names stay in the draft', async () => {
  const f = fixture(); await f.store.load()
  f.store.edit({ mainSessionTitle: '小鲸鱼' }); await settle(f.store)
  assert.equal(f.saved().mainSessionTitle, '小鲸鱼')
  for (const value of ['', '鲸'.repeat(17)]) {
    f.store.edit({ mainSessionTitle: value }); await settle(f.store)
    assert.ok(f.store.getSnapshot().formErrors.mainSessionTitle)
    assert.equal(f.saved().mainSessionTitle, '小鲸鱼')
  }
  f.store.edit({ mainSessionTitle: '鲸鱼娘' }); await settle(f.store)
  assert.equal(f.saved().mainSessionTitle, '鲸鱼娘')
  await f.store.dispose()
})

test('shared workspace roots autosave as paths and invalid drafts do not erase the saved list',async()=>{
  const f=fixture();await f.store.load()
  assert.equal(f.store.getSnapshot().draft.allowedWorkspaceRoots,'')
  f.store.edit({allowedWorkspaceRoots:'/projects/one\n/projects/two\n/projects/one\n'})
  await settle(f.store)
  assert.deepEqual(f.saved().allowedWorkspaceRoots,['/projects/one','/projects/two'])
  f.store.edit({allowedWorkspaceRoots:'relative/project',backupEnabled:false})
  await settle(f.store)
  assert.ok(f.store.getSnapshot().formErrors.allowedWorkspaceRoots)
  assert.deepEqual(f.saved().allowedWorkspaceRoots,['/projects/one','/projects/two'])
  assert.equal(f.saved().backupEnabled,false)
  f.store.edit({allowedWorkspaceRoots:''});await settle(f.store)
  assert.deepEqual(f.saved().allowedWorkspaceRoots,[])
  await f.store.dispose()
})
