/** Verify the plugin registered by the Web profile against the isolated SQLite seed. */
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'

export const inject = ['appReady', 'tools']

async function verify(ctx, root) {
  const tool = ctx.tools.get('personal_agent')
  const queries = JSON.parse(await readFile(path.join(root, 'profile-queries.json'), 'utf8'))
  const results = []
  const healthReadyAtEpochMs = Date.now()
  for (const args of queries) {
    const value = await tool.execute(args, { signal: AbortSignal.timeout(30000), callId: 'association-view-' + results.length })
    const original = JSON.stringify(value)
    const [{ text }] = tool.output.render(args, value)
    assert.equal(JSON.stringify(value), original)
    assert.equal(tool.output.render(args, JSON.parse(original))[0].text, text)
    const view = JSON.parse(text)
    if (args.action === 'search_history') {
      assert.deepEqual(value.records, value.results)
      assert.equal(view.records, undefined)
      assert.deepEqual(view.results.map(row => row.id), value.results.map(row => row.id))
      assert.equal(view.retrieval.filters.rawSearch, true)
    } else if (args.action === 'memory_search') {
      assert.equal(view.memoryRetrieval, undefined)
      assert.deepEqual(view.memoryPage, value.memoryPage)
      assert.deepEqual(view.historyPage, value.historyPage)
    } else {
      assert.equal(view.id, args.sessionTaskId)
      assert(view.messages.some(msg => msg.owners.some(owner => owner.id === view.id && !('title' in owner))))
    }
    results.push({ args, value, text })
  }
  await writeFile(path.join(root, 'profile-ready.tmp'), JSON.stringify({ ok: true, results, healthReadyAtEpochMs }) + '\n')
  await rename(path.join(root, 'profile-ready.tmp'), path.join(root, 'profile-ready.json'))
}

export function apply(ctx) {
  const root = process.env.DSH_SCALE_PROFILE_ROOT
  ctx.effect(() => {
    let pending
    const stop = ctx.appReady.onReady(() => {
      pending = verify(ctx, root).catch(error => writeFile(path.join(root, 'profile-failure.json'), JSON.stringify({ error: error.stack })))
    })
    return async () => { stop(); await pending }
  })
}
