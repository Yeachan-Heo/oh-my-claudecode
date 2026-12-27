#!/usr/bin/env node
/* global console */
// UserPromptExpansion: a typed /oh-my-claudecode:<name> of a skill that is off for this user is blocked. A command the user types
// does not pass through PreToolUse, so this hook is the gate for it. Off unless OMC_SKILL_STATES=1; printing nothing allows it.
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { readStdin } from './lib/stdin.mjs';
import { skillStateExpansionDenial } from './lib/skill-state-gates.mjs';

hardenWindowsExeSearch();

async function main() {
  const reason = skillStateExpansionDenial(await readStdin());
  if (reason) console.log(JSON.stringify({ decision: 'block', reason }));
}

// A failing hook must not hold the prompt: an error here leaves the command allowed.
main().catch(() => {});
