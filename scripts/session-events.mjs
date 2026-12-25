#!/usr/bin/env node
/* global console, process */
/**
 * Stream Deck pending-action hook (ESM). `session-events.mjs deck` is registered on PermissionRequest (matcher `*`) and on
 * Notification (matcher `idle_prompt`) in hooks/hooks.json. It only records what the session waits for, so `omc deck`
 * can show it; it never answers a prompt. While deck.enabled is off it exits before it reads stdin.
 */
import { readStdin } from './lib/stdin.mjs';
import { deckEnabled, deckEventForHook, writeDeckEntry } from './lib/deck-events.mjs';

const CONTINUE = JSON.stringify({ continue: true, suppressOutput: true });

async function main() {
  if (process.argv[2] !== 'deck' || !deckEnabled()) {
    console.log(CONTINUE);
    return;
  }
  try {
    const data = JSON.parse(await readStdin());
    const event = deckEventForHook(data);
    if (event) writeDeckEntry({ sessionId: data.session_id || data.sessionId || '', kind: event.kind, toolName: event.toolName, toolUseId: event.toolUseId, toolInput: event.toolInput, env: process.env });
  } catch {
    // The entry is advisory: a failed write never changes what the hook prints.
  }
  console.log(CONTINUE);
}

main();
