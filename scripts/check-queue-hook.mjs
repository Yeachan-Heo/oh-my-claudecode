#!/usr/bin/env node
/**
 * PreToolUse hook for Bash and Monitor calls. A heavy check (scripts/lib/heavy-check.mjs) waits for a slot of the check queue (omc queue)
 * and keeps it until the call settles (scripts/post-tool-verifier.mjs, scripts/check-queue-release.mjs). Off unless OMC_CHECK_QUEUE=1, and
 * never in CI, on Windows, or under a command that already holds a slot (OMC_CHECK_QUEUE_HELD=1). The hook only waits: it never denies the
 * call or changes its input, and any failure lets the call start.
 */

import { enqueueToolTicket, holdToolTicket, waitForCheckSlot } from './lib/check-queue.mjs';
import { heavyCheckLabel } from './lib/heavy-check.mjs';
import { resolveHostPid } from './lib/session-owner.mjs';
import { readStdin } from './lib/stdin.mjs';

// The hook's own limit in hooks/hooks.json is 600 s; the wait ends before it.
const MAX_WAIT_MS = 9 * 60 * 1000;
const NOTICE_AFTER_MS = 5000;

function enabled(env, platform) {
  return env.OMC_CHECK_QUEUE === '1' && env.OMC_CHECK_QUEUE_HELD !== '1' && (env.CI ?? '') === '' && platform !== 'win32';
}

function say(text) {
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } })}\n`);
}

async function main() {
  if (!enabled(process.env, process.platform)) return;
  const data = JSON.parse(await readStdin());
  if (data?.tool_name !== 'Bash' && data?.tool_name !== 'Monitor') return;
  const command = data.tool_input?.command;
  const label = typeof command === 'string' ? heavyCheckLabel(command) : null;
  const sessionId = data.session_id;
  const toolUseId = data.tool_use_id;
  if (label === null || typeof sessionId !== 'string' || sessionId === '' || typeof toolUseId !== 'string' || toolUseId === '') return;
  const started = Date.now();
  const ticket = await enqueueToolTicket({
    label,
    cwd: typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : process.cwd(),
    sessionId,
    agentId: typeof data.agent_id === 'string' ? data.agent_id : null,
    toolUseId,
    command,
  });
  let position = null;
  const outcome = await waitForCheckSlot({ ticket, maxWaitMs: MAX_WAIT_MS, onWait: (wait) => { position ??= wait.position; } });
  if (outcome === 'timeout') {
    say('[OMC] The check queue was full for 9 minutes, so this command starts without a slot.');
    return;
  }
  if (!(await holdToolTicket(ticket.id, resolveHostPid(process.env)))) return;
  const waited = Date.now() - started;
  if (waited > NOTICE_AFTER_MS) {
    const where = position === null ? '' : ` (started at position ${position})`;
    say(`[OMC] This command waited ${Math.round(waited / 1000)}s for a check slot${where}.`);
  }
}

main().catch(() => {
  // Any failure lets the call start without a slot.
});
