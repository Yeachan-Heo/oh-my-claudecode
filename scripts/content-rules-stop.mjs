#!/usr/bin/env node

/**
 * Stop and SubagentStop Hook: content rules with `on: final-text` (OMC_CONTENT_RULES=1, content-rules.mjs, default off).
 *
 * A rule whose condition matches the last assistant message blocks the stop once per session, and its text tells the model
 * what to fix. One block per turn carries the texts of all matching rules. The hook never blocks when the host has already
 * continued the stop (stop_hook_active), on a context-limit stop, on a user abort or on an authentication error.
 */

import { join } from 'path';
import { readStdin } from './lib/stdin.mjs';
import { contentRulesEnabled, openContentRules, stopContentDecision } from './lib/content-rules.mjs';
import { isAuthenticationError, isContextLimitStop, isUserAbort } from './lib/stop-reasons.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';

const CONTINUE = { continue: true, suppressOutput: true };

async function main() {
  if (!contentRulesEnabled()) {
    console.log(JSON.stringify(CONTINUE));
    return;
  }

  try {
    const data = JSON.parse(await readStdin());
    if (data.stop_hook_active || isContextLimitStop(data) || isUserAbort(data) || isAuthenticationError(data)) {
      console.log(JSON.stringify(CONTINUE));
      return;
    }

    const directory = data.cwd || data.directory || process.cwd();
    const session = await openContentRules({
      directory,
      sessionId: data.session_id || data.sessionId || '',
      agentId: data.agent_id || data.agentId || '',
      stateDir: join(await resolveOmcStateRoot(directory), 'state'),
    });
    const decision = session && stopContentDecision(session, {
      lastAssistantMessage: typeof data.last_assistant_message === 'string' ? data.last_assistant_message : '',
    });
    if (!decision) {
      console.log(JSON.stringify(CONTINUE));
      return;
    }

    decision.commit();
    console.log(JSON.stringify({ decision: 'block', reason: decision.reason }));
  } catch {
    // Always continue on error: a content rule never blocks a stop it cannot evaluate.
    console.log(JSON.stringify(CONTINUE));
  }
}

main();
