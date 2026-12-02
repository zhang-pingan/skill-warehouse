/** Verify R-021 through the actual registered tool in an isolated, keyless Harness profile. */
import assert from 'node:assert/strict'
import { writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

export const inject = ['appReady', 'tools']

/** Own and drain one readiness probe before the profile shuts down. */
export function apply(ctx) {
  ctx.effect(() => {
    let pending
    const stop = ctx.appReady.onReady(() => {
      pending = (async () => {
        const root = process.env.DSH_SCALE_PROFILE_ROOT
        const tool = ctx.tools.get('personal_agent')
        assert(tool)
        const request = args => tool.execute(args, { signal: AbortSignal.timeout(30000), callId: 'r021-probe' })
        const health = await request({ action: 'health' })
        assert.equal(health.ok, true)
        const direct = await request({ action: 'memory_search', query: 'invoice rounding', includeHistory: false })
        assert.equal(direct.memories[0].match.origin, 'direct')
        assert.deepEqual(direct.memories[0].matchedTerms, ['invoice', 'rounding'])
        assert.equal(direct.memoryPage.linkedRecall.status, 'disabled')
        const topic = await request({ action: 'memory_search', query: '帮我查一下退款规则', includeHistory: false })
        assert(topic.memories.length)
        assert(topic.memoryRetrieval.topicTerms.includes('退款'))
        const linked = await request({ action: 'memory_search', query: 'export charset', limit: 1 })
        assert.equal(linked.memories[0].matchMode, 'task-linked')
        const via = linked.memories[0].association
        const evidence = await request({ action: 'memory_get', sessionTaskId: via.sessionTaskId, evidenceId: via.evidenceId })
        assert(evidence.content.includes(via.quote))
        assert.equal(linked.memoryPage.hasMore, true)
        const next = await request({ action: 'memory_search', query: 'export charset', limit: 1, memoryOffset: linked.memoryPage.nextOffset })
        assert.notEqual(next.memories[0].id, linked.memories[0].id)
        for (const action of ['route', 'execute']) {
          const result = await request({ action, objective: 'Continue unavailable work', intent: 'continue', query: 'nonexistentquasarpayload' })
          assert.equal(result.code, 'EXECUTION_TARGET_NOT_FOUND')
        }
        const result = { ok: true, memoryRecallVerified: true, memory: health.memory, direct, topic, linked, next,
          healthReadyAtEpochMs: Date.now(), applicationReadyAt: performance.now(), processUptimeMs: process.uptime() * 1000 }
        await writeFile(path.join(root, 'profile-ready.tmp'), JSON.stringify(result) + '\n')
        await rename(path.join(root, 'profile-ready.tmp'), path.join(root, 'profile-ready.json'))
      })().catch(async error => {
        await writeFile(path.join(process.env.DSH_SCALE_PROFILE_ROOT, 'profile-failure.json'), JSON.stringify({ message: error.message, stack: error.stack }) + '\n')
      })
    })
    return async () => { stop(); await pending }
  })
}
