/** Verify Caller-weighted actual tool pages and source reads without dispatching a worker. */
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
export const inject = ['appReady', 'tools']
export function apply(ctx) {
  ctx.effect(() => {
    let pending
    const stop = ctx.appReady.onReady(() => {
      pending = (async () => {
        const root = process.env.DSH_SCALE_PROFILE_ROOT
        const tool = ctx.tools.get('personal_agent')
        assert(tool)
        const input = JSON.parse(await readFile(path.join(root, 'profile-queries.json'), 'utf8'))
        const request = args => tool.execute(args, { signal: AbortSignal.timeout(30000), callId: 'r023-registered' })
        const health = await request({ action: 'health' })
        assert(health.ok)
        const responses = []
        for (const { expectedTaskId, expectedTerm, ...args } of input) {
          const response = await request(args)
          if (['route','execute'].includes(args.action)) {
            assert.equal(response.code, 'EXECUTION_TARGET_NOT_FOUND')
            assert.equal(response.discovery.candidates[0].sessionTaskId, expectedTaskId)
            assert.equal(response.discovery.candidates[0].relevance.rank, 1)
            assert(response.discovery.candidates[0].relevance.queryWeight === 3)
            assert.equal(response.discovery.association.status, 'not-run')
          } else {
            const record = (response.results ?? response.sessionTasks)[0]
            assert.equal(record.id, expectedTaskId)
            assert.equal(record.relevance.rank, 1)
            assert(record.relevance.queryWeight === 3)
            assert.deepEqual(record.matchedTerms, [expectedTerm])
            const original = await request({ action: 'memory_get', sessionTaskId: record.id, evidenceId: record.matches[0].evidenceId, projectId: args.projectId })
            assert(original.content.includes(expectedTerm))
          }
          responses.push({ args, response })
        }
        await writeFile(path.join(root, 'profile-ready.tmp'), JSON.stringify({ ok: true, queryWeightVerified: true, responses, healthReadyAtEpochMs: Date.now() }) + '\n')
        await rename(path.join(root, 'profile-ready.tmp'), path.join(root, 'profile-ready.json'))
      })().catch(error => writeFile(path.join(process.env.DSH_SCALE_PROFILE_ROOT, 'profile-failure.json'), JSON.stringify({ message: error.message, stack: error.stack }) + '\n'))
    })
    return async () => { stop(); await pending }
  })
}
