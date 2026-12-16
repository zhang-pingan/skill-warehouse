/** Model-only retrieval views. The tool value, UI and query readers retain the complete service result. */
import { isDeepStrictEqual as equal } from 'node:util'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const words = list => Array.isArray(list) && list.every(word => typeof word === 'string')

function historyTask(row) {
  if (row?.type !== 'session-task' || !object(row.relevance) || !object(row.match)) return row
  const relevance = { ...row.relevance }
  const result = { ...row, relevance }
  const { fields, supplementalNames } = row.match
  if (words(row.matchedTerms)) {
    const full = new Set(row.matchedTerms).size
    if (result.score === full) delete result.score
    if (relevance.full === full) delete relevance.full
  }
  if (words(supplementalNames) && relevance.supplemental === new Set(supplementalNames).size) delete relevance.supplemental
  if (object(fields)) {
    const hits = ['title', 'goal', 'summary'].filter(key => Object.hasOwn(fields, key)).map(key => fields[key])
    if (hits.every(words) && relevance.metadata === new Set(hits.flat()).size) delete relevance.metadata
  }
  delete relevance.weak
  if (object(relevance.local)) {
    relevance.local = { ...relevance.local }
    delete relevance.local.width
  }
  return result
}

function historyView(value) {
  const { records, results, historyRetrieval: history, retrieval } = value
  if (Object.hasOwn(value, 'records') && (!Array.isArray(results) || !equal(records, results))) return value
  const view = { ...value }
  delete view.records
  if (retrieval?.mode === 'lexical' && Array.isArray(results)) view.results = results.map(historyTask)
  if (object(history?.filters) && object(retrieval?.filters)) {
    const merged = { ...history, ...retrieval, filters: { ...history.filters, ...retrieval.filters } }
    if (Object.keys(history).every(key => key === 'filters' || equal(history[key], merged[key]))
        && Object.keys(history.filters).every(key => equal(history.filters[key], merged.filters[key]))) {
      view.retrieval = merged
      delete view.historyRetrieval
    }
  }
  return view
}

function memoryView(value) {
  const { retrieval, memoryRetrieval, memoryPage, historyRetrieval, sessionTasks } = value
  const view = { ...value }
  if (historyRetrieval?.mode === 'lexical' && Array.isArray(sessionTasks)) view.sessionTasks = sessionTasks.map(historyTask)
  if (!object(retrieval?.groups?.memories)) return view
  const memories = { ...retrieval.groups.memories }
  for (const key of ['returned', 'remaining', 'linkedRecall']) {
    if (memoryPage && Object.hasOwn(memoryPage, key) && equal(memoryPage[key], memories[key])) delete memories[key]
  }
  if (object(memoryRetrieval) && Object.entries(memoryRetrieval).every(([key, item]) =>
    Object.hasOwn(memories, key) && equal(memories[key], item))) delete view.memoryRetrieval
  view.retrieval = { ...retrieval, groups: { ...retrieval.groups, memories } }
  return view
}

/** Select a view by action and result type. Unrecognized results pass through unchanged. */
export function modelToolOutput(args, value) {
  if (!object(value)) return value
  switch (args?.action) {
    case 'search_history': return historyView(value)
    case 'memory_search': return memoryView(value)
    case 'memory_get': {
      if (value.type !== 'session-task' || !args.sessionTaskId || args.sessionTaskId !== value.id
          || !value.title || !Array.isArray(value.messages)) return value
      return { ...value, messages: value.messages.map(message => !Array.isArray(message.owners) ? message : {
        ...message, owners: message.owners.map(owner => {
          if (owner.id !== value.id || owner.title !== value.title) return owner
          const { title, ...reference } = owner
          return reference
        }),
      }) }
    }
    default: return value
  }
}
