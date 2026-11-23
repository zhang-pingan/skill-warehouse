import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { resolveConfig } from '../lib/config.js'
import { PersonalAgentService } from '../lib/service.js'
import { defaultRuntimeSettings, resolveRuntimeSettings } from '../lib/runtime-settings.js'

test('runtime settings validate user-editable values and keep first-run Cordis defaults', () => {
  const config = resolveConfig({ importIntervalMs: 20 * 60_000, historyRetentionDays: 45, backupRetention: 20, dshWorkerEnabled: false, dshWorkerPresets: ['standard', 'cordis'], defaultDshPreset: 'cordis', workerBudgetMs: 60_000, routeResumeThreshold: 0.9 })
  const defaults = defaultRuntimeSettings(config)
  assert.equal(defaults.importIntervalMs, 20 * 60_000)
  assert.equal(defaults.historyRetentionDays, 45)
  assert.equal(defaults.backupRetention, 20)
  assert.equal(defaults.historyStartupSyncEnabled, true)
  assert.equal(defaults.historyPeriodicSyncEnabled, true)
  assert.equal(defaults.codexWorkerEnabled, false)
  assert.equal(defaults.memorySearchIncludeCandidates, false)
  assert.throws(() => resolveRuntimeSettings({ memorySearchIncludeCandidates: 'true' }, defaults), /must be a boolean/)
  assert.equal(defaults.dshWorkerEnabled, false)
  assert.deepEqual(defaults.dshWorkerPresets, ['standard', 'cordis'])
  assert.equal(defaults.defaultWorkerPriority, 'dsh_cordis')
  assert.equal(defaults.workerBudgetMs, 60_000)
  assert.equal(defaults.routeResumeThreshold, 0.9)
  assert.throws(() => resolveRuntimeSettings({ backupRetention: 1 }, defaults), /backupRetention/)
  assert.throws(() => resolveRuntimeSettings({ inboxRetryEnabled: 'false' }, defaults), /inboxRetryEnabled/)
  assert.throws(() => resolveRuntimeSettings({ codexMutations: true }, defaults), /Unknown setting/)
  assert.throws(() => resolveRuntimeSettings({ dshWorkerPresets: ['standard'], defaultWorkerPriority: 'dsh_cordis' }, defaults), /Default worker preset must be included/)
  const changed = resolveRuntimeSettings({ historyStartupSyncEnabled: false, historyPeriodicSyncEnabled: true, dshWorkerEnabled: true, dshWorkerPresets: ['standard', 'cordis'], defaultWorkerPriority: 'dsh_standard', workerBudgetMs: 90_000, routeResumeThreshold: 0.75 }, defaults)
  assert.equal(changed.historyStartupSyncEnabled, false)
  assert.equal(changed.historyPeriodicSyncEnabled, true)
  assert.equal(changed.defaultWorkerPriority, 'dsh_standard')
  assert.equal(changed.routeResumeThreshold, 0.75)
})

test('background language accepts only the two settings choices at every config entry', () => {
  const defaults = defaultRuntimeSettings(resolveConfig())
  assert.equal(defaults.defaultLanguage, 'zh-CN')
  for (const defaultLanguage of ['zh-CN', 'en']) {
    assert.equal(resolveConfig({ defaultLanguage }).defaultLanguage, defaultLanguage)
    assert.equal(resolveRuntimeSettings({ defaultLanguage }, defaults).defaultLanguage, defaultLanguage)
  }
  for (const defaultLanguage of ['', 'fr', 'en-US', 'English', null, 1]) {
    assert.throws(() => resolveConfig({ defaultLanguage }), /defaultLanguage must be zh-CN or en/)
    assert.throws(() => resolveRuntimeSettings({ defaultLanguage }, defaults), /defaultLanguage must be zh-CN or en/)
  }
})

test('runtime settings persist across service restarts and update extraction atomically', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'personal-agent-settings-test-'))
  const config = resolveConfig({ dataDir: path.join(root, 'data'), codexHome: path.join(root, 'codex') })
  const first = new PersonalAgentService(config)
  let second
  try {
    await first.initialize()
    const current = first.runtimeSettingsView().settings
    const changed = first.updateRuntimeSettings({
      ...current,
      historySyncEnabled: false,
      importIntervalMs: 30 * 60_000,
      inboxRetryEnabled: false,
      backupRetention: 21,
      historyRetentionDays: 45,
      historyBatchSize: 16,
      memoryExtractionEnabled: false,
      memorySearchIncludeCandidates: true,
      defaultLanguage: 'en',
    })
    assert.equal(changed.previous.historySyncEnabled, true)
    assert.equal(changed.settings.historySyncEnabled, false)
    assert.equal(changed.settings.memoryExtractionEnabled, false)
    assert.equal(first.historyConfig.historyRetentionDays, 45)
    assert.equal(first.codexImporter.config.historyBatchSize, 16)
    const row = first.database.db.prepare('SELECT settings_json FROM runtime_settings WHERE singleton=1').get()
    assert.equal(JSON.parse(row.settings_json).historyRetentionDays, 45)
    assert.equal(JSON.parse(row.settings_json).memoryExtractionEnabled, false)
    assert.throws(() => first.updateRuntimeSettings({ ...changed.settings, backupRetention: 1 }), /backupRetention/)
    assert.equal(first.runtimeSettingsView().settings.memoryExtractionEnabled, false)
    await first.dispose()

    second = new PersonalAgentService(config)
    await second.initialize()
    assert.equal(second.runtimeSettingsView().settings.importIntervalMs, 30 * 60_000)
    assert.equal(second.runtimeSettingsView().settings.historyRetentionDays, 45)
    assert.equal(second.runtimeSettingsView().settings.backupRetention, 21)
    assert.equal(second.runtimeSettingsView().settings.memoryExtractionEnabled, false)
    assert.equal(second.runtimeSettingsView().settings.memorySearchIncludeCandidates, true)
    assert.equal(second.runtimeSettingsView().settings.defaultLanguage, 'en')
  } finally {
    await second?.dispose()
    if (!first.disposed) await first.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})


test('Inbox retry budgets validate at profile load and when saving runtime settings', () => {
  const config = resolveConfig({ inboxBatchSize: 3, inboxRetryLimit: 2, inboxRetryBudgetMs: 20 })
  const defaults = defaultRuntimeSettings(config)
  assert.equal(defaults.inboxBatchSize, 3)
  assert.equal(defaults.inboxRetryLimit, 2)
  assert.equal(defaults.inboxRetryBudgetMs, 20)
  for (const [key,value] of [['inboxBatchSize',0],['inboxRetryLimit',21],['inboxRetryBudgetMs',60001]]) {
    assert.throws(() => resolveConfig({ [key]: value }), new RegExp(key))
    assert.throws(() => resolveRuntimeSettings({ [key]: value }, defaults), new RegExp(key))
  }
})

test('legacy analysis and Codex settings migrate once and support independent overrides', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pac-settings-migration-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const modelPolicies = {
    shared: { worker: 'dsh_subagent', provider: 'fixture', model: 'shared' },
    fast: { worker: 'dsh_subagent', provider: 'fixture', model: 'fast' },
  }
  const config = resolveConfig({ dataDir: root, codexHome: path.join(root, 'codex'),
    modelPolicies, backgroundModelPolicy: 'shared', taskAssociationModelPolicy: null })
  assert.equal(config.memoryExtractionModelPolicy, 'shared')
  assert.equal(config.taskAssociationModelPolicy, null)
  const initial = new PersonalAgentService(config)
  await initial.initialize()
  try {
    initial.database.db.prepare('INSERT INTO runtime_settings VALUES(1,?,?)').run(JSON.stringify({
      modelPolicies, backgroundModelPolicy: 'shared', analysisInputChars: 64000, analysisOutputChars: 8000,
      analysisBudgetMs: 60000, codexWorkerEnabled: true,
    }), new Date().toISOString())
  } finally { await initial.dispose() }
  const migrated = new PersonalAgentService(config)
  await migrated.initialize()
  try {
    assert.equal(migrated.config.codexHistoryEnabled, true)
    assert.equal(migrated.config.memoryExtractionInputChars, 64000)
    assert.equal(migrated.config.workerEvidenceInputChars, 64000)
    assert.equal(migrated.config.workerResultOutputChars, 8000)
    assert.equal(migrated.config.taskAssociationBudgetMs, 60000)
    assert.equal(migrated.config.taskAssociationModelPolicy, 'shared')
    const row = migrated.database.db.prepare('SELECT settings_json FROM runtime_settings').get()
    assert.equal(Object.hasOwn(JSON.parse(row.settings_json), 'backgroundModelPolicy'), false)
    migrated.updateRuntimeSettings({ taskAssociationModelPolicy: 'fast', taskAssociationInputChars: 32000 })
    assert.equal(migrated.config.memoryExtractionModelPolicy, 'shared')
    assert.equal(migrated.config.memoryExtractionInputChars, 64000)
    assert.equal(migrated.config.taskAssociationModelPolicy, 'fast')
    assert.equal(migrated.config.taskAssociationInputChars, 32000)
  } finally { await migrated.dispose() }
})
