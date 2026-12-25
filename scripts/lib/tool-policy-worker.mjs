// Worker for the tool policy files (tool-policy-custom.mjs). It loads one policy module from its source text and, when the module
// covers this event and tool, runs its fn for one call. The hook process ends the worker when the timeout passes, which also stops
// a policy that never returns.

import { parentPort, workerData } from 'worker_threads';

const DECISIONS = new Set(['allow', 'ask', 'deny', 'instruct']);

async function run({ source, eventType, toolName, toolInput, payload, sessionId }) {
  let name = null;
  let loaded = false;
  try {
    const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
    const policy = (await import(url)).default;
    if (policy === null || typeof policy !== 'object' || typeof policy.fn !== 'function' || !Array.isArray(policy.events) || !Array.isArray(policy.tools)) {
      return { status: 'error', name, loaded, message: 'the module must default-export { name, events, tools, fn }' };
    }
    name = typeof policy.name === 'string' && policy.name !== '' ? policy.name : null;
    loaded = true;
    if (!policy.events.includes(eventType) || !policy.tools.includes(toolName)) return { status: 'skip' };
    const returned = await policy.fn({ eventType, toolName, toolInput, payload, session: { id: sessionId } });
    if (returned === undefined || returned === null) return { status: 'ok', name, decision: 'allow', reason: '' };
    if (typeof returned !== 'object' || !DECISIONS.has(returned.decision) || typeof returned.reason !== 'string') {
      return { status: 'error', name, loaded, message: 'fn must return undefined or { decision, reason }' };
    }
    return { status: 'ok', name, decision: returned.decision, reason: returned.reason };
  } catch (error) {
    return { status: 'error', name, loaded, message: error instanceof Error ? error.message : String(error) };
  }
}

run(workerData).then((outcome) => parentPort.postMessage(outcome));
