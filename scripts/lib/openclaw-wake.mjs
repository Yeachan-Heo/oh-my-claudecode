// OpenClaw wake for the script hooks. The call sites load this file only when OMC_OPENCLAW=1 and never await it: the hook
// answer does not depend on the wake. The wake runs in a detached sender (openclaw-wake-send.mjs) that imports the built
// dist/openclaw/hook-wake.js, so a slow gateway cannot hold a hook past its own timeout.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isOffRecordEgress } from './off-record-gate.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from './secret-literals.mjs';

const SENDER = fileURLToPath(new URL('./openclaw-wake-send.mjs', import.meta.url));

export function wakeOpenClawForHook(event, context) {
  const { prompt, toolInput, ...openClawContext } = context;
  if (isOffRecordEgress({ sessionId: openClawContext.sessionId, prompt })) return;
  // The same stored secret literals the scripts mask their other outputs with. The gate above sees the raw prompt.
  const { literals } = loadSecretLiterals();
  const mask = (value) => (value === undefined || literals.length === 0 ? value : maskStoredSecretsIn(value, literals));
  const child = spawn(process.execPath, [SENDER], {
    detached: true,
    stdio: ['pipe', 'ignore', process.env.OMC_OPENCLAW_DEBUG === '1' ? 'inherit' : 'ignore'],
    windowsHide: true,
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.unref();
  // The write callback runs once the payload has left for the pipe. Until then the stdin handle keeps the hook alive.
  child.stdin.end(
    JSON.stringify({ event, context: { ...openClawContext, prompt: mask(prompt), toolInput: mask(toolInput) } }),
    () => child.stdin.unref(),
  );
}
