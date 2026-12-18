#!/usr/bin/env node
/**
 * PreToolUse guard for the computer-use tools of the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1). It denies two calls:
 * launch_app of a terminal or a password manager, and type_text whose text holds a credential by its form. The reason never
 * repeats the text. Any error allows the call.
 */
import { pathToFileURL } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { maskHighConfidenceSecrets } from './lib/jev-mask.mjs';
import { computerUseEnabled, isComputerTool } from './lib/computer-use.mjs';

// Matched as a substring of the application name in lower case: terminals and password managers.
export const DENIED_APPS = [
  'terminal', 'konsole', 'xterm', 'kitty', 'alacritty', 'tilix', 'terminator', 'wezterm', 'iterm', 'powershell', 'cmd.exe',
  'bitwarden', 'keepass', '1password', 'lastpass', 'dashlane', 'enpass',
];
const APP_FIELDS = ['name', 'launch_path', 'bundle_id'];

/** Returns the reason to deny the call, or null when the call is allowed. */
export function computerGuardReason(data) {
  const toolName = data?.tool_name;
  if (!isComputerTool(toolName)) return null;
  const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};

  if (/launch_app$/.test(toolName)) {
    for (const field of APP_FIELDS) {
      const value = input[field];
      if (typeof value === 'string' && DENIED_APPS.some(app => value.toLowerCase().includes(app))) {
        return 'OMC computer guard: launching a terminal or a password manager is not allowed.';
      }
    }
  }

  if (/type_text$/.test(toolName) && typeof input.text === 'string' && maskHighConfidenceSecrets(input.text) !== input.text) {
    return 'OMC computer guard: the text looks like a credential, so it was not typed.';
  }
  return null;
}

async function main() {
  if (!computerUseEnabled()) {
    console.log(JSON.stringify({ continue: true }));
    return;
  }
  try {
    const reason = computerGuardReason(JSON.parse(await readStdin()));
    const response = { continue: true };
    if (reason) {
      response.hookSpecificOutput = {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      };
    }
    console.log(JSON.stringify(response));
  } catch {
    console.log(JSON.stringify({ continue: true }));
  }
}

// Only run when executed directly (not when imported for testing)
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
