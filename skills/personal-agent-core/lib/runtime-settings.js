import { normalizeWorkspaceRoots } from './worker-workspace.js'
import { WECHAT_DEFAULTS, validateWechatSetting } from './wechat-config.js'
import { WORKER_PRIORITIES } from './worker-policy.js'

const analysisPolicyKeys = ['memoryExtractionModelPolicy', 'taskAssociationModelPolicy']
export const MAX_TOOL_RESULT_LIMIT = 200

/** Expand legacy shared settings once, giving explicit per-feature values precedence. */
export function migrateSharedAnalysisSettings(input) {
  const settings = { ...input }
  const aliases = {
    backgroundModelPolicy: analysisPolicyKeys,
    analysisBudgetMs: ['taskAssociationBudgetMs'],
    analysisInputChars: ['memoryExtractionInputChars', 'taskAssociationInputChars', 'workerEvidenceInputChars'],
    analysisOutputChars: ['memoryExtractionOutputChars', 'taskAssociationOutputChars', 'workerResultOutputChars'],
  }
  for (const [oldKey, newKeys] of Object.entries(aliases)) {
    if (!Object.hasOwn(settings, oldKey)) continue
    for (const key of newKeys) if (!Object.hasOwn(settings, key)) settings[key] = settings[oldKey]
    delete settings[oldKey]
  }
  return settings
}
/** Runtime-editable preferences for background work and history import. */

export const RUNTIME_SETTING_KEYS = Object.freeze([
  ...Object.keys(WECHAT_DEFAULTS),
  'mainSessionTitle',
  'defaultLanguage',
  'hotHistoryDays',
  'archiveCapacityBytes',
  'leaseTtlMs',
  'workerHeartbeatMs',
  'workerHeartbeatEnabled',
  'routeAmbiguityGap',
  ...analysisPolicyKeys,
  'defaultWorkerPriority',
  'allowedWorkspaceRoots',
  'workerModelPolicies',
  'workerCapabilities',
  'routeCandidateLimit',
  'modelPolicies',
  'semanticRoutingEnabled',
  'memoryExtractionEnabled',
  'memorySearchIncludeCandidates',
  'memorySearchDefaultLimit',
  'memorySearchMaxLimit',
  'memoryExtractionIntervalMs',
  'memoryExtractionBatchSize',
  'memoryExtractionRetryLimit',
  'memoryExtractionBudgetMs',
  'cleanupEnabled',
  'cleanupIntervalMs',
  'taskAssociationBudgetMs',
  'taskAssociationInputChars',
  'taskAssociationOutputChars',
  'memoryExtractionInputChars',
  'memoryExtractionOutputChars',
  'workerEvidenceInputChars',
  'workerResultOutputChars',
  'historySyncEnabled',
  'historyStartupSyncEnabled',
  'historyPeriodicSyncEnabled',
  'dshWorkerEnabled',
  'codexWorkerEnabled',
  'codexHistoryEnabled',
  'dshWorkerPresets',
  'workerBudgetMs',
  'routeResumeThreshold',
  'importIntervalMs',
  'inboxRetryEnabled',
  'inboxRetryIntervalMs',
  'inboxBatchSize',
  'inboxRetryLimit',
  'inboxRetryBudgetMs',
  'backupEnabled',
  'backupIntervalMs',
  'backupRetention',
  'historyRetentionDays',
  'historyBatchSize',
  'historyBatchMs',
  'historyReadBytes',
  'maxImportFileBytes',
  'maxHistoryRecordBytes',
])

const ranges = Object.freeze({
  routeCandidateLimit: [1, 200],
  memorySearchDefaultLimit: [1, MAX_TOOL_RESULT_LIMIT], memorySearchMaxLimit: [1, MAX_TOOL_RESULT_LIMIT],
  hotHistoryDays: [1, 36500], archiveCapacityBytes: [1048576, 1099511627776],
  leaseTtlMs: [1000, 3600000], workerHeartbeatMs: [100, 1800000],
  memoryExtractionIntervalMs: [1000, 604800000], memoryExtractionBatchSize: [1, 200], memoryExtractionRetryLimit: [1, 20], memoryExtractionBudgetMs: [1, 3600000],
  cleanupIntervalMs: [60000, 31536000000], taskAssociationBudgetMs: [1, 3600000],
  taskAssociationInputChars: [1000, 1000000], taskAssociationOutputChars: [1000, 100000],
  memoryExtractionInputChars: [1000, 1000000], memoryExtractionOutputChars: [1000, 100000],
  workerEvidenceInputChars: [1000, 1000000], workerResultOutputChars: [1000, 100000],
  importIntervalMs: [60_000, 24 * 60 * 60_000],
  inboxRetryIntervalMs: [5_000, 60 * 60_000],
  inboxBatchSize: [1, 1000], inboxRetryLimit: [1, 20], inboxRetryBudgetMs: [1, 60_000],
  backupIntervalMs: [60 * 60_000, 365 * 24 * 60 * 60_000],
  backupRetention: [2, 1_000],
  historyRetentionDays: [1, 3_650],
  historyBatchSize: [1, 1_000],
  historyBatchMs: [1, 10_000],
  historyReadBytes: [1_024, 256 * 1024 * 1024],
  maxImportFileBytes: [1_048_576, 1_024 * 1024 * 1024],
  maxHistoryRecordBytes: [1_048_576, 1_024 * 1024 * 1024],
  workerBudgetMs: [1, 24 * 60 * 60_000],
})

const presetPattern = /^[a-z][a-z0-9-]{0,31}$/

/**
 * Build the first-run settings from the plugin's Cordis configuration.
 * @param config - validated plugin configuration.
 * @returns immutable runtime settings.
 */
export function defaultRuntimeSettings(config) {
  return Object.freeze({
    ...Object.fromEntries(Object.entries(WECHAT_DEFAULTS).map(([key, fallback]) => [key, config[key] ?? fallback])),
    mainSessionTitle: config.mainSessionTitle,
    defaultLanguage: config.defaultLanguage,
    hotHistoryDays: config.hotHistoryDays,
    archiveCapacityBytes: config.archiveCapacityBytes,
    leaseTtlMs: config.leaseTtlMs,
    workerHeartbeatMs: config.workerHeartbeatMs,
    workerHeartbeatEnabled: config.workerHeartbeatEnabled,
    routeAmbiguityGap: config.routeAmbiguityGap,
    memoryExtractionModelPolicy: config.memoryExtractionModelPolicy,
    taskAssociationModelPolicy: config.taskAssociationModelPolicy,
    defaultWorkerPriority: config.defaultWorkerPriority,
    allowedWorkspaceRoots: [...(config.allowedWorkspaceRoots ?? [])],
    workerModelPolicies: config.workerModelPolicies,
    workerCapabilities: config.workerCapabilities,
    routeCandidateLimit: config.routeCandidateLimit,
    modelPolicies: config.modelPolicies,
    semanticRoutingEnabled: config.semanticRoutingEnabled,
    memoryExtractionEnabled: config.memoryExtractionEnabled,
    memorySearchIncludeCandidates: config.memorySearchIncludeCandidates,
    memorySearchDefaultLimit: config.memorySearchDefaultLimit,
    memorySearchMaxLimit: config.memorySearchMaxLimit,
    memoryExtractionIntervalMs: config.memoryExtractionIntervalMs,
    memoryExtractionBatchSize: config.memoryExtractionBatchSize,
    memoryExtractionRetryLimit: config.memoryExtractionRetryLimit,
    memoryExtractionBudgetMs: config.memoryExtractionBudgetMs,
    cleanupEnabled: config.cleanupEnabled,
    cleanupIntervalMs: config.cleanupIntervalMs,
    taskAssociationBudgetMs: config.taskAssociationBudgetMs,
    taskAssociationInputChars: config.taskAssociationInputChars,
    taskAssociationOutputChars: config.taskAssociationOutputChars,
    memoryExtractionInputChars: config.memoryExtractionInputChars,
    memoryExtractionOutputChars: config.memoryExtractionOutputChars,
    workerEvidenceInputChars: config.workerEvidenceInputChars,
    workerResultOutputChars: config.workerResultOutputChars,

    historySyncEnabled: config.historyRead,
    historyStartupSyncEnabled: config.historyRead,
    historyPeriodicSyncEnabled: config.historyRead,
    dshWorkerEnabled: config.dshWorkerEnabled,
    codexWorkerEnabled: config.codexWorkerEnabled,
    codexHistoryEnabled: config.codexHistoryEnabled,
    dshWorkerPresets: [...config.dshWorkerPresets],
    workerBudgetMs: config.workerBudgetMs,
    routeResumeThreshold: config.routeResumeThreshold,
    importIntervalMs: config.importIntervalMs,
    inboxRetryEnabled: true,
    inboxRetryIntervalMs: config.inboxRetryIntervalMs,
    inboxBatchSize: config.inboxBatchSize,
    inboxRetryLimit: config.inboxRetryLimit,
    inboxRetryBudgetMs: config.inboxRetryBudgetMs,
    backupEnabled: true,
    backupIntervalMs: config.backupIntervalMs,
    backupRetention: config.backupRetention,
    historyRetentionDays: config.historyRetentionDays,
    historyBatchSize: config.historyBatchSize,
    historyBatchMs: config.historyBatchMs,
    historyReadBytes: config.historyReadBytes,
    maxImportFileBytes: config.maxImportFileBytes,
    maxHistoryRecordBytes: config.maxHistoryRecordBytes,
  })
}

/**
 * Merge and validate a complete persisted or submitted settings document.
 * @param input - settings values to apply.
 * @param base - current validated settings used for omitted fields.
 * @returns immutable validated settings.
 */
export function resolveRuntimeSettings(input, base) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Settings must be a JSON object')
  const keys = new Set(RUNTIME_SETTING_KEYS)
  for (const key of Object.keys(input)) if (!keys.has(key)) throw new TypeError(`Unknown setting: ${key}`)
  const value = { ...base }
  for (const key of RUNTIME_SETTING_KEYS) {
    if (Object.hasOwn(input, key)) value[key] = input[key]
    if (validateWechatSetting(key, value[key])) continue
    if (key === 'allowedWorkspaceRoots') {
      value[key] = normalizeWorkspaceRoots(value[key])
      continue
    }
    if (key === 'mainSessionTitle') {
      if (typeof value[key] !== 'string' || /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(value[key])) throw new TypeError('主会话名称不能包含控制字符。')
      value[key] = value[key].replace(/\s+/gu, ' ').trim()
      if (!value[key] || Buffer.byteLength(value[key], 'utf8') > 48) throw new TypeError('主会话名称不能为空，最多支持 48 字节（约 16 个汉字）。')
      continue
    }
    if (key === 'defaultLanguage') {
      if (!['zh-CN', 'en'].includes(value[key])) throw new TypeError('defaultLanguage must be zh-CN or en')
      continue
    }
    if (analysisPolicyKeys.includes(key)) {
      if (value[key] !== null && typeof value[key] !== 'string') throw new TypeError(`${key} must be a model policy name or null`)
      continue
    }
    if (key === 'defaultWorkerPriority') {
      if (!Object.hasOwn(WORKER_PRIORITIES, value[key])) throw new TypeError('Invalid defaultWorkerPriority')
      continue
    }
    if (key === 'workerModelPolicies' || key === 'workerCapabilities') {
      if (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key])) throw new TypeError(`Invalid ${key}`)
      const allowed = key === 'workerModelPolicies' ? Object.keys(WORKER_PRIORITIES) : ['codex','dsh_subagent']
      for (const [name, item] of Object.entries(value[key])) {
        if (!allowed.includes(name) || (key === 'workerModelPolicies' ? typeof item !== 'string' : !Array.isArray(item) || item.some(cap => typeof cap !== 'string' || !cap.trim()))) throw new TypeError(`Invalid ${key}`)
      }
      continue
    }
    if (key === 'modelPolicies') {
      if (!value[key] || typeof value[key] !== 'object' || Array.isArray(value[key])) throw new TypeError('modelPolicies must be an object')
      const names = new Set()
      value[key] = Object.fromEntries(Object.entries(value[key]).map(([name, policy]) => {
        const normalizedName = name.trim()
        if (!normalizedName) throw new TypeError('Model policy name must be nonempty')
        if (names.has(normalizedName)) throw new TypeError(`Duplicate model policy name: "${normalizedName}"`)
        names.add(normalizedName)
        if (!policy || typeof policy.model !== 'string' || !policy.model.trim()) throw new TypeError('Invalid model policy')
        if (policy.effort !== undefined && (typeof policy.effort !== 'string' || !policy.effort.trim())) throw new TypeError('Model policy effort must be a nonempty string')
        if (policy.provider != null && typeof policy.provider !== 'string') throw new TypeError('Model policy provider must be a string')
        if (Object.hasOwn(policy, 'agentPreset')) throw new TypeError('Model policies do not select presets')
        const provider = policy.provider?.trim()
        return [normalizedName, {
          model: policy.model.trim(),
          ...(provider ? { provider } : {}),
          ...(policy.effort ? { effort: policy.effort.trim() } : {}),
        }]
      }))
      continue
    }
    if (key === 'dshWorkerPresets') {
      if (!Array.isArray(value[key]) || value[key].length === 0 || value[key].some(item => typeof item !== 'string' || !presetPattern.test(item))) throw new TypeError('dshWorkerPresets must contain preset ids')
      value[key] = [...new Set(value[key])]
      continue
    }
    if (key === 'routeResumeThreshold' || key === 'routeAmbiguityGap') {
      if (!Number.isFinite(value[key]) || value[key] < 0 || value[key] > 1) throw new TypeError(`${key} must be from 0 to 1`)
      continue
    }
    if (key.endsWith('Enabled') || key === 'memorySearchIncludeCandidates') {
      if (typeof value[key] !== 'boolean') throw new TypeError(`${key} must be a boolean`)
      continue
    }
    const range = ranges[key]
    if (!Number.isSafeInteger(value[key]) || value[key] < range[0] || value[key] > range[1]) {
      throw new TypeError(`${key} must be an integer from ${range[0]} to ${range[1]}`)
    }
  }
  const selected = WORKER_PRIORITIES[value.defaultWorkerPriority]
  if (selected.worker === 'codex' && !value.codexWorkerEnabled) throw new TypeError('Codex must be enabled before selecting its default priority')
  if (selected.agentPreset && !value.dshWorkerPresets.includes(selected.agentPreset)) throw new TypeError('Default worker preset must be included in dshWorkerPresets')
  if (value.workerHeartbeatMs * 2 >= value.leaseTtlMs) throw new TypeError('workerHeartbeatMs must be less than half of leaseTtlMs')
  if (value.memorySearchDefaultLimit > value.memorySearchMaxLimit) throw new TypeError('memorySearchDefaultLimit must not exceed memorySearchMaxLimit')
  for (const key of analysisPolicyKeys) {
    const name = value[key] = value[key]?.trim() || null
    if (name && (!Object.hasOwn(value.modelPolicies, name) || !value.modelPolicies[name].provider)) {
      throw new TypeError(`${key} requires a configured model policy with a provider ID`)
    }
  }
  value.workerModelPolicies = Object.fromEntries(Object.entries(value.workerModelPolicies).map(([priority, name]) => [priority, name.trim()]))
  for (const [priority, name] of Object.entries(value.workerModelPolicies)) {
    if (name && (!Object.hasOwn(value.modelPolicies, name) || (priority !== 'codex' && !value.modelPolicies[name].provider))) {
      throw new TypeError(`Worker model policy is missing or incompatible: ${priority}`)
    }
  }
  return Object.freeze(value)
}
