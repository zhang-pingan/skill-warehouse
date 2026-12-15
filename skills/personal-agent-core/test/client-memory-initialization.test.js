import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function fixture(t, listResponse = () => ({ records: [{ type: 'entity', id: 'old', name: 'Old entity' }], supplementary: [], nextOffset: 100, index: { entities: 1 } }), storage = new Map(), date = Date) {
  const hooks = [], effects = [], cleanups = [], timers = new Map(), listeners = new Map(), requests = []
  let cursor = 0, timerId = 0, confirm = false, tree
  const escapeSelectionRef = { current: null }
  const React = {
    Fragment: 'Fragment',
    useState(initial) { const key = cursor++; if (!(key in hooks)) hooks[key] = typeof initial === 'function' ? initial() : initial; return [hooks[key], value => { hooks[key] = typeof value === 'function' ? value(hooks[key]) : value }] },
    useMemo(compute, deps) { const key = cursor++; if (!hooks[key] || deps.some((value, i) => value !== hooks[key].deps[i])) hooks[key] = { value: compute(), deps }; return hooks[key].value },
    useRef(initial) { const key = cursor++; return hooks[key] ??= { current: initial } },
    useEffect(callback, deps) { const key = cursor++; if (!hooks[key] || deps.some((value, i) => value !== hooks[key][i])) { hooks[key] = deps; effects.push({ key, callback }) } },
  }
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { matchMedia: () => ({ matches: false }), confirm: () => confirm, clearTimeout: id => timers.delete(id), setTimeout: callback => { timers.set(++timerId, callback); return timerId } }
  window.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }
  const document = { hidden: false, addEventListener: (key, value) => listeners.set(key, value), removeEventListener: key => listeners.delete(key) }
  const requestMemoryInitialization = (method, signal) => { const deferred = Promise.withResolvers(); requests.push({ method, signal, ...deferred }); return deferred.promise }
  let listCalls = 0
  const requestMemory = async (method, params, body, signal) => { listCalls++; return listResponse(params, signal, method, body) }
  const start = client.indexOf('    function localDateTime('), end = client.indexOf('\n    function MemoryOverlay(', start)
  const MemoryBrowser = runInNewContext(client.slice(client.indexOf('    function memoryGraphData('),client.indexOf('    function MemoryGraph('))+client.slice(start, end) + ';MemoryBrowser', { React, h, Button: 'button', Glyph: 'glyph', window, document, Date: date, AbortController, requestMemoryInitialization, requestMemory, MemoryGraph: 'MemoryGraph', IconTrashOutlineRegular:'trash', IconPlusOutlineRegular:'plus' })
  const render = () => { cursor = 0; tree = MemoryBrowser({ t: key => key, escapeSelectionRef }); while (effects.length) { const { key, callback } = effects.shift(); cleanups[key]?.(); cleanups[key] = callback() } return tree }
  const nodes = () => { const values = []; const walk = node => { if (Array.isArray(node)) node.forEach(walk); else if (node && typeof node === 'object') { values.push(node); walk(node.children) } }; walk(tree); return values }
  const button = label => nodes().find(node => node.type === 'button' && node.children.includes(label))
  const settle = () => new Promise(resolve => setImmediate(resolve))
  t.after(async () => { cleanups.forEach(cleanup => cleanup?.()); for (const req of requests) req.resolve({ running: false }); await settle(); assert.equal(timers.size, 0); assert.equal(listeners.size, 0) })
  render()
  return { render, button, nodes, requests, timers, listeners, document, settle, escapeSelectionRef, setConfirm(value) { confirm = value }, get listCalls() { return listCalls } }
}

test('initialization requires confirmation, disables duplicate operations, and refreshes records after completion', async t => {
  const f = fixture(t)
  assert.equal(f.button('memoryInitialize').props.disabled, true)
  f.requests[0].resolve({ running: false, state: 'idle' }); await f.settle(); f.render()
  assert.equal(f.button('memoryInitialize').props.disabled, false)
  f.button('memoryInitialize').props.onClick(); await f.settle()
  assert.equal(f.requests.filter(req => req.method === 'POST').length, 0)
  f.setConfirm(true)
  f.button('memoryInitialize').props.onClick(); f.button('memoryInitialize').props.onClick()
  assert.equal(f.requests.filter(req => req.method === 'POST').length, 1)
  f.requests.at(-1).resolve({ running: true, state: 'running', phase: 'draining' }); await f.settle(); f.render()
  assert.equal(f.button('memoryInitializing').props.disabled, true)
  assert.equal(f.button('memoryRun'), undefined)
  assert.equal(f.nodes().some(node => node.children.includes('Old entity')), false)
  assert.ok(f.nodes().some(node => node.children.includes('memoryInitializeDraining')))
  const calls = f.listCalls
  f.requests.at(-1).resolve({ running: false, state: 'succeeded', phase: 'done' }); await f.settle(); f.render()
  assert.equal(f.listCalls, calls + 1)
  assert.equal(f.button('memoryInitialize').props.disabled, false)
  assert.ok(f.nodes().some(node => node.children.includes('memoryInitialized')))
})

test('loading more supplementary sources advances the host cursor and retains earlier sources', async t => {
  const offsets = []
  const f = fixture(t, params => {
    offsets.push(params.offset)
    return { version: 'stable', records: [], graphRecords: [], supplementary: [{id:params.offset?'second':'first',type:'raw-hit',content:params.offset?'Second raw source':'First raw source'}], nextOffset:params.offset+100, hasMore:params.offset===0 }
  })
  f.requests[0].resolve({running:false,state:'idle'}); await f.settle(); f.render()
  f.button('memoryLoadMore').props.onClick(); await f.settle(); f.render()
  assert.deepEqual(offsets, [0,100])
  assert.ok(f.nodes().some(node=>node.children.includes('First raw source')))
  assert.ok(f.nodes().some(node=>node.children.includes('Second raw source')))
  assert.equal(f.button('memoryLoadMore'), undefined)
})

test('a stale candidate page can reload from page one without discarding the visible rows', async t => {
  const queries = []
  const first = { id: 'first', type: 'entity', name: 'Candidate one' }
  const f = fixture(t, params => {
    queries.push(params)
    if (params.offset) throw new Error('Records changed during paging')
    return { version: 'page-one', records: params.type === 'candidates' ? [first] : [], supplementary: [], nextOffset: 100, hasMore: true }
  })
  await f.settle(); f.render()
  f.button('memoryCandidates').props.onClick()
  await f.settle(); f.render()
  f.button('memoryLoadMore').props.onClick()
  await f.settle(); f.render()
  assert.equal(queries.at(-1).version, 'page-one')
  assert.equal(f.button('memoryLoadMore'), undefined)
  assert.ok(f.nodes().some(node => node.children.includes('Candidate one')))
  f.button('memoryRetryList').props.onClick()
  await f.settle(); f.render()
  assert.equal(queries.at(-1).type, 'candidates')
  assert.equal(queries.at(-1).offset, 0)
  assert.equal(queries.at(-1).version, undefined)
  assert.equal(f.button('memoryRetryList'), undefined)
})

test('mutation refreshes the submitted filters without applying draft edits', async t => {
  const queries = []
  const f = fixture(t, (params, signal, method) => {
    if (method === 'GET') queries.push(params)
    return { records: [], supplementary: [], nextOffset: 100, hasMore: false }
  })
  await f.settle(); f.render()
  const searchField = () => f.nodes().find(node => node.type === 'label' && node.children.includes('memorySearchLabel')).children[1]
  searchField().props.onChange({ currentTarget: { value: 'unsaved draft' } })
  f.render()
  f.button('memoryRebuild').props.onClick()
  await f.settle(); f.render()
  assert.equal(queries.length, 2)
  assert.equal(queries.at(-1).query, '')
  assert.equal(searchField().props.value, 'unsaved draft')
})

test('date shortcuts follow the local calendar and reopen with the last shortcut or 30 days after a manual edit', async t => {
  let today = '2026-11-20T15:30:00';
  class BrowserDate extends Date {
    constructor(...args) { super(...(args.length ? args : [today])) }
  }
  const storage = new Map(), queries = []
  const response = params => {
    queries.push(params)
    return { records: [], supplementary: [], range: { from: params.from, to: params.to }, nextOffset: 100, hasMore: true }
  }
  const open = () => fixture(t, response, storage, BrowserDate)
  const fields = view => view.nodes().filter(node => node.props.type === 'datetime-local')
  const expectRange = (view, selected, from, to) => {
    const active = ['memoryToday', 'memoryLast7Days', 'memoryLast30Days'].filter(label => view.button(label).props['aria-pressed'])
    assert.deepEqual(active, selected ? [selected] : [])
    assert.deepEqual(fields(view).map(node => node.props.value), [from, to])
  }
  const first = open()
  expectRange(first, 'memoryLast30Days', '2026-10-22T00:00:00.000', '2026-11-20T23:59:59.999')
  first.button('memoryToday').props.onClick()
  first.render()
  expectRange(first, 'memoryToday', '2026-11-20T00:00:00.000', '2026-11-20T23:59:59.999')
  first.button('memoryLast7Days').props.onClick()
  await first.settle()
  first.render()
  expectRange(first, 'memoryLast7Days', '2026-11-14T00:00:00.000', '2026-11-20T23:59:59.999')
  assert.equal(queries.at(-1).from, new Date('2026-11-14T00:00:00').toISOString())
  assert.equal(queries.at(-1).to, new Date('2026-11-20T23:59:59.999').toISOString())
  assert.equal(Object.hasOwn(queries.at(-1), 'days'), false)

  today = '2026-11-21T00:30:00'
  const reopened = open()
  await reopened.settle()
  reopened.render()
  expectRange(reopened, 'memoryLast7Days', '2026-11-15T00:00:00.000', '2026-11-21T23:59:59.999')
  fields(reopened)[0].props.onChange({ currentTarget: { value: '' } })
  reopened.render()
  expectRange(reopened, null, '', '2026-11-21T23:59:59.999')
  reopened.button('memoryLoadMore').props.onClick()
  assert.equal(queries.at(-1).from, new Date('2026-11-15T00:00:00').toISOString())
  reopened.nodes().find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await reopened.settle()
  reopened.render()
  assert.equal(queries.at(-1).from, '')
  assert.ok(reopened.nodes().some(node => node.children.some(child => typeof child === 'string' && child.startsWith('memoryTo: '))))
  expectRange(open(), 'memoryLast30Days', '2026-10-23T00:00:00.000', '2026-11-21T23:59:59.999')
})

test('opening during initialization restores progress, retains failed-after-clear status, and stops polling when hidden', async t => {
  const f = fixture(t)
  f.requests[0].resolve({ running: true, state: 'running', phase: 'importing' }); await f.settle(); f.render()
  assert.ok(f.nodes().some(node => node.children.includes('memoryInitializeImporting')))
  assert.equal(f.button('memoryInitializing').props.disabled, true)
  f.document.hidden = true; f.listeners.get('visibilitychange')()
  assert.equal(f.timers.size, 0)
  f.document.hidden = false; f.listeners.get('visibilitychange')()
  f.requests.at(-1).resolve({ running: false, state: 'failed', cleared: true, lastError: 'storage failure' }); await f.settle(); f.render()
  assert.ok(f.nodes().some(node => node.props.role === 'alert' && node.children.some(child => typeof child === 'string' && child.includes('memoryInitializeFailedAfterClear'))))
  assert.equal(f.button('memoryInitialize').props.disabled, false)
})

test('initialization copy is registered in both live client dictionaries and locale resources', () => {
  const start = client.indexOf('const zh = {'), end = client.indexOf('    const CSS', start)
  assert.ok(end > start)
  const dictionaries = runInNewContext(client.slice(client.indexOf('    function memoryGraphData('),client.indexOf('    function MemoryGraph('))+client.slice(start, end) + ';({zh,en})')
  for (const language of ['zh', 'en']) {
    const resource = JSON.parse(readFileSync(new URL(`../locale/${language}.json`, import.meta.url), 'utf8'))
    for (const [key, value] of Object.entries(resource).filter(([key]) => key.startsWith('memoryInitializ'))) assert.equal(dictionaries[language][key], value, `${language}.${key}`)
  }
})

test('clearing selection aborts details and a delayed reply cannot restore them', async t => {
  const pending=Promise.withResolvers();let signal
  const f=fixture(t,(params,requestSignal)=>{if(params.entityId){signal=requestSignal;return pending.promise}return{records:[],graphRecords:[],supplementary:[],nextOffset:100}})
  f.requests[0].resolve({running:false});await f.settle();f.render()
  const graph=()=>f.nodes().find(node=>node.type==='MemoryGraph')
  graph().props.onSelect({type:'entity',id:'late'});f.render();assert.ok(f.button('memoryClearSelection'))
  assert.equal(f.escapeSelectionRef.current(),true);f.render();assert.equal(signal.aborted,true);assert.equal(graph().props.selected,null)
  pending.resolve({id:'late',type:'entity',name:'Stale entity'});await f.settle();f.render()
  assert.equal(f.button('memoryClearSelection'),undefined);assert.equal(f.nodes().some(node=>node.children.includes('Stale entity')),false)
  assert.equal(f.escapeSelectionRef.current,null)
})

test('derived graph relationships show endpoints without fetching or exposing record mutations', async t => {
  const f=fixture(t);f.requests[0].resolve({running:false});await f.settle();f.render();const calls=f.listCalls
  f.nodes().find(node=>node.type==='MemoryGraph').props.onSelect({type:'relation',id:'derived',derived:true,relation:'has-memory',fromKind:'session-task',fromId:'task',fromLabel:'Task title',toKind:'memory',toId:'memory',toLabel:'Memory text'})
  f.render();assert.equal(f.listCalls,calls);assert.ok(f.button('Task title'));assert.ok(f.button('Memory text'))
  assert.equal(f.button('memorySave'),undefined);assert.equal(f.button('memoryDelete'),undefined)
  f.button('memoryClearSelection').props.onClick();f.render();assert.equal(f.nodes().find(node=>node.type==='MemoryGraph').props.selected,null)
})

test('scoped memory details preserve source and cannot overwrite hidden shared fields', async t => {
  const reads=[]
  const f=fixture(t,(params,signal,method)=>{
    reads.push({params,method})
    if(params.entityId)return {id:params.entityId,type:'entity',name:'Atlas',attributes:{},tags:[],aliases:[],sources:[]}
    return {records:[{id:'atlas',type:'entity',name:'Atlas'}],supplementary:[],hasMore:false}
  })
  f.requests[0].resolve({running:false});await f.settle();f.render()
  const source=()=>f.nodes().find(x=>x.type==='label'&&x.children.includes('memorySource')).children[1]
  source().props.onChange({currentTarget:{value:'dsh'}});f.render()
  f.nodes().find(x=>x.type==='form').props.onSubmit({preventDefault(){}})
  await f.settle();f.render()
  f.nodes().find(x=>x.props.className==='pac-memory-record').props.onClick()
  await f.settle();f.render()
  assert.equal(reads.at(-1).params.entityId,'atlas');assert.equal(reads.at(-1).params.sourceSystem,'dsh')
  assert.equal(f.button('memorySave').props.disabled,true)
  assert.ok(f.nodes().some(x=>x.children.includes('memoryScopedEditHint')))
  assert.equal(f.nodes().find(x=>x.type==='label'&&x.children.includes('memorySearchLabel')).children[1].props.disabled,false)
  f.button('memoryReset').props.onClick();await f.settle();f.render()
  f.nodes().find(x=>x.props.className==='pac-memory-record').props.onClick()
  await f.settle();f.render()
  assert.equal(f.button('memorySave').props.disabled,false)
})

test('scoped task message pagination retains source on every page',async t=>{
  const pages=[]
  const f=fixture(t,params=>{
    if(params.sessionTaskId){
      pages.push(params)
      return {id:params.sessionTaskId,type:'session-task',title:'Task',version:'v1',entities:[],memories:[],messages:[{id:'message-'+pages.length,evidenceId:'evidence-'+pages.length,role:'user'}],hasMore:pages.length===1}
    }
    return {records:[{id:'task',type:'session-task',title:'Task'}],supplementary:[],hasMore:false}
  })
  f.requests[0].resolve({running:false});await f.settle();f.render()
  f.nodes().find(x=>x.type==='label'&&x.children.includes('memorySource')).children[1].props.onChange({currentTarget:{value:'codex'}})
  f.render();f.nodes().find(x=>x.type==='form').props.onSubmit({preventDefault(){}})
  await f.settle();f.render()
  f.nodes().find(x=>x.props.className==='pac-memory-record').props.onClick()
  await f.settle();f.render();f.button('memoryLoadMore').props.onClick()
  await f.settle();f.render()
  assert.equal(pages.length,2);assert.ok(pages.every(x=>x.sourceSystem==='codex'))
  assert.equal(pages[1].offset,1);assert.equal(pages[1].version,'v1')
})
