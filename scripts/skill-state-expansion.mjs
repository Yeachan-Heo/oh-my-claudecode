#!/usr/bin/env node
/* global console */
// UserPromptExpansion: a typed /oh-my-claudecode:<name> of a skill that is off for this user is blocked. A command the user types
// does not pass through PreToolUse, so this hook is the gate for it. Off unless OMC_SKILL_STATES=1; printing nothing allows it.
import { readStdin } from './lib/stdin.mjs';
import {
  bundledSkillKey,
  resolveSkillStatesFailOpen,
  skillStateDenialReason,
  skillStateOf,
  skillStatesEnabled,
} from './lib/skill-states.mjs';

async function main() {
  const input = await readStdin();
  if (!skillStatesEnabled()) return;
  let data;
  try {
    data = JSON.parse(input);
  } catch {
    return;
  }
  const key = bundledSkillKey(data?.command_name, { cwd: data?.cwd });
  if (!key) return;
  const state = skillStateOf(key, resolveSkillStatesFailOpen({ cwd: data?.cwd }));
  if (state.state !== 'off') return;
  console.log(JSON.stringify({ decision: 'block', reason: skillStateDenialReason(key, state.by, { cwd: data?.cwd }) }));
}

// A failing hook must not hold the prompt: an error here leaves the command allowed.
main().catch(() => {});
