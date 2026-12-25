// Detached OpenClaw sender. scripts/lib/openclaw-wake.mjs starts it after the hook has answered and writes one JSON object
// { event, context } to stdin. It loads the built wake function (dist/openclaw/hook-wake.js) and sends the event. The parent
// ignores its stdio. With OMC_OPENCLAW_DEBUG=1 its console.error lines (the OpenClaw debug output and a failed wake) are
// appended to <OMC state root>/state/openclaw-wake.log instead.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { format } from 'node:util';
import { resolveOmcStateRoot } from './state-root.mjs';

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}

async function routeDebugLogToFile(directory) {
  if (process.env.OMC_OPENCLAW_DEBUG !== '1') return;
  const root = await resolveOmcStateRoot(directory || process.cwd());
  mkdirSync(join(root, 'state'), { recursive: true });
  const logPath = join(root, 'state', 'openclaw-wake.log');
  console.error = (...args) => appendFileSync(logPath, `${new Date().toISOString()} ${format(...args)}\n`);
}

async function main() {
  const { event, context: { stateDir, ...context } } = JSON.parse(await readStdin());
  await routeDebugLogToFile(context.projectPath);
  const { wakeOpenClawForHook } = await import(new URL('../../dist/openclaw/hook-wake.js', import.meta.url).href);
  if (event !== 'stop') {
    wakeOpenClawForHook(event, context);
    return;
  }
  // The bridge rule (shouldWakeOpenClawOnStop): an unchanged zero-backlog repo state stays silent. The idle cooldown does not apply.
  const { shouldWakeOpenClawOnStop, recordIdleNotificationSent } = await import(new URL('../../dist/hooks/persistent-mode/index.js', import.meta.url).href);
  const { getIdleNotificationRepoState } = await import(new URL('../../dist/hooks/persistent-mode/idle-repo-state.js', import.meta.url).href);
  const repoState = getIdleNotificationRepoState(context.projectPath);
  if (!shouldWakeOpenClawOnStop(stateDir, context.sessionId, repoState)) return;
  wakeOpenClawForHook(event, context);
  // The record is written by the function the bridge uses (bridge.ts recordIdleNotificationSent), so the next stop with the same
  // repo state and an empty backlog stays silent.
  recordIdleNotificationSent(stateDir, context.sessionId, repoState);
}

main().catch((error) => {
  console.error(`openclaw wake failed: ${error?.message ?? error}`);
});
