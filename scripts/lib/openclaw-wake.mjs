// OpenClaw wake for the script hooks. The call sites load this file only when OMC_OPENCLAW=1 and never await it: the hook
// answer does not depend on the wake. The wake runs in a detached sender (openclaw-wake-send.mjs) that imports the built
// dist/openclaw/hook-wake.js, so a slow gateway cannot hold a hook past its own timeout.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isOffRecordEgress } from './off-record-gate.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from './secret-literals.mjs';

const SENDER = fileURLToPath(new URL('./openclaw-wake-send.mjs', import.meta.url));

export function wakeOpenClawForHook(event, context) {
  // DISABLE_OMC and OMC_SKIP_HOOKS (by event token) turn the wake off, as they turn off the script hooks.
  const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim());
  if (process.env.DISABLE_OMC === '1' || process.env.DISABLE_OMC === 'true' || skipHooks.includes(event)) return;
  const { prompt, toolInput, toolOutput, question, ...openClawContext } = context;
  if (isOffRecordEgress({ sessionId: openClawContext.sessionId, prompt })) return;
  // The same stored secret literals the scripts mask their other outputs with. The gate above sees the raw prompt.
  const { literals, notice } = loadSecretLiterals();
  const mask = (value) => (value === undefined || literals.length === 0 ? value : maskStoredSecretsIn(value, literals));
  // A store that cannot be read gives no literals, so the text fields would go out unmasked: with a notice none of them is sent.
  const text = notice ? {} : {
    prompt: mask(prompt),
    toolInput: mask(toolInput),
    toolOutput: mask(toolOutput),
    question: mask(question),
  };
  const child = spawn(process.execPath, [SENDER], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.unref();
  // The write callback runs once the payload has left for the pipe. Until then the stdin handle keeps the hook alive.
  child.stdin.end(
    JSON.stringify({ event, context: { ...openClawContext, ...text } }),
    () => child.stdin.unref(),
  );
}
