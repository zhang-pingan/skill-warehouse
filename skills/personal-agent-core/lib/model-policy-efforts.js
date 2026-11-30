/** Select the model catalogs that constrain a policy's reasoning effort. */
function policyTargets(settings, name, policy) {
  const codex = settings.workerModelPolicies.codex === name;
  const dsh = [settings.memoryExtractionModelPolicy, settings.taskAssociationModelPolicy,
    settings.workerModelPolicies.dsh_standard, settings.workerModelPolicies.dsh_cordis].includes(name);
  return {
    provider: dsh || !codex ? policy.provider : undefined,
    model: policy.model,
    codex: codex || !policy.provider,
  };
}

function unavailable(message, statusCode = 400) {
  return Object.assign(new Error(message), { code: 'POLICY_MODEL_EFFORT_UNAVAILABLE', statusCode });
}

/** Read exact DSH model metadata and the connected Codex model catalog without starting either backend. */
export async function modelPolicyEfforts({ llm, adapter }, { provider, model, codex }, signal) {
  const catalogs = [];
  if (provider) {
    const info = await llm.resolveModelInfo(provider, model, signal);
    catalogs.push(info.reasoning?.efforts.map(({ id }) => id) ?? []);
  }
  if (codex) {
    if (!adapter?.initialized) throw unavailable('Connect the Codex worker to check its model reasoning levels.', 409);
    const socket = adapter.ws;
    const epoch = adapter.connectionEpoch;
    const cursors = new Set();
    let cursor;
    for (;;) {
      signal?.throwIfAborted();
      const page = await adapter.request('model/list', { includeHidden: true, ...(cursor ? { cursor } : {}) }, { socket, epoch });
      signal?.throwIfAborted();
      const entry = page.data.find(item => item.model === model);
      if (entry) {
        catalogs.push(entry.supportedReasoningEfforts.map(item => item.reasoningEffort));
        break;
      }
      cursor = page.nextCursor;
      if (!cursor || cursors.has(cursor)) throw unavailable(`Codex does not list reasoning levels for model "${model}".`);
      cursors.add(cursor);
    }
  }
  return [...new Set(catalogs[0] ?? [])].filter(effort => catalogs.every(levels => levels.includes(effort)));
}

/** Check new explicit effort selections before the settings transaction. */
export async function validateModelPolicyEfforts(dependencies, previous, next, signal) {
  for (const [name, policy] of Object.entries(next.modelPolicies)) {
    if (!policy.effort) continue;
    const target = policyTargets(next, name, policy);
    const old = Object.hasOwn(previous.modelPolicies, name) ? previous.modelPolicies[name] : null;
    if (old?.effort === policy.effort && JSON.stringify(policyTargets(previous, name, old)) === JSON.stringify(target)) continue;
    const efforts = await modelPolicyEfforts(dependencies, target, signal);
    if (!efforts.includes(policy.effort)) {
      throw unavailable(`Model policy "${name}": "${policy.effort}" is unavailable for "${policy.model}" with the selected backends.`);
    }
  }
}
