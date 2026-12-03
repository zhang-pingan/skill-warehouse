/** Check ranked task messages through the registered tool without permitting worker dispatch. */
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import path from 'node:path'
export const inject = ['appReady', 'tools']
export function apply(ctx) {
  ctx.effect(() => {
    let pending
    const stop = ctx.appReady.onReady(() => {
      pending = (async () => {
        const root = process.env.DSH_SCALE_PROFILE_ROOT, tool = ctx.tools.get('personal_agent')
        assert(tool)
        const requests = JSON.parse(await readFile(path.join(root, 'profile-queries.json'), 'utf8'))
        let call = 0
        const request = args => tool.execute(args, { signal: AbortSignal.timeout(30000), callId: 'r025-preview-read-' + (++call) })
        const health = await request({ action: 'health' }); assert(health.ok)
        const responses = []
        for (const { expectedTaskId, expectedEvidenceId, expectedText, ...args } of requests) {
          const response = await request(args), discovery = ['route', 'execute'].includes(args.action)
          const record = discovery ? response.discovery.candidates[0] : (response.results ?? response.sessionTasks)[0]
          const evidenceIds = discovery ? record.evidenceIds : record.matches.map(hit => hit.evidenceId)
          assert.equal(record.sessionTaskId ?? record.id, expectedTaskId)
          assert.equal(evidenceIds[0], expectedEvidenceId)
          assert(evidenceIds.length <= 5)
          if (discovery) {
            assert.equal(response.code, 'EXECUTION_TARGET_NOT_FOUND')
            assert.equal(response.discovery.association.status, 'not-run')
          }
          const original = await request({ action: 'memory_get', sessionTaskId: expectedTaskId, evidenceId: expectedEvidenceId, contextLimit: 0, projectId: args.projectId })
          assert.equal(original.content, expectedText)
          responses.push({ args, response, original })
        }
        await writeFile(path.join(root, 'profile-ready.tmp'), JSON.stringify({ ok: true, messagePreviewVerified: true, responses, healthReadyAtEpochMs: Date.now() }) + '\n')
        await rename(path.join(root, 'profile-ready.tmp'), path.join(root, 'profile-ready.json'))
      })().catch(error => writeFile(path.join(process.env.DSH_SCALE_PROFILE_ROOT, 'profile-failure.json'), JSON.stringify({ message: error.message, stack: error.stack }) + '\n'))
    })
    return async () => { stop(); await pending }
  })
}
