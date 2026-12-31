#!/usr/bin/env node
/**
 * Frees the check-queue slots of tool calls that do not settle through PostToolUse: a permission that was denied (PermissionDenied), a
 * finished batch of tool calls (PostToolBatch), the end of the main agent's turn (Stop) and an interrupt (Interrupt). Only tool tickets are
 * freed; the process of a background command keeps its slot. The tickets of a subagent end with it (subagent-tracker.mjs). Exits 0 on any
 * failure and writes nothing to stdout.
 */

import { readdirSync } from 'node:fs';
import { getGlobalOmcStatePath } from './lib/global-state-root.mjs';
import { readStdin } from './lib/stdin.mjs';

// Without a tool ticket file the queue module is not loaded.
function hasToolTicketFile() {
  try {
    return readdirSync(getGlobalOmcStatePath('check-queue')).some((name) => name.startsWith('tool-'));
  } catch {
    return false;
  }
}

async function main() {
  if (!hasToolTicketFile()) return;
  const data = JSON.parse(await readStdin());
  const sessionId = data?.session_id;
  if (typeof sessionId !== 'string' || sessionId === '') return;
  const queue = await import('./lib/check-queue.mjs');
  switch (data.hook_event_name) {
    case 'PermissionDenied':
      if (typeof data.tool_use_id === 'string') queue.releaseToolTicket({ sessionId, toolUseId: data.tool_use_id });
      break;
    case 'PostToolBatch':
      for (const call of Array.isArray(data.tool_calls) ? data.tool_calls : []) {
        if (typeof call?.tool_use_id === 'string') queue.releaseToolTicket({ sessionId, toolUseId: call.tool_use_id });
      }
      break;
    case 'Stop':
      queue.releaseSessionToolTickets({ sessionId, includeAgents: false });
      break;
    case 'Interrupt':
      queue.releaseSessionToolTickets({ sessionId, includeAgents: true });
      break;
    default:
      break;
  }
}

main().catch(() => {
  // A release that fails leaves the ticket for its expiry: the session ends or 30 minutes pass.
});
