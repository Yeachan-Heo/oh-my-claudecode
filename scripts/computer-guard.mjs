#!/usr/bin/env node
/**
 * PreToolUse guard for the computer-use tools of the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1). It denies two kinds of
 * call: launch_app of a terminal or a password manager, and a text-entry tool (type_text, paste, set_value) whose text holds a
 * credential by its form. This is a best-effort advisory guard, not a boundary: it sees only the named fields and the names
 * listed above. The reason never repeats the text. Any error allows the call.
 */
import { pathToFileURL } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { maskHighConfidenceSecrets } from './lib/jev-mask.mjs';
import { computerUseEnabled, isComputerTool } from './lib/computer-use.mjs';

// Terminals and password managers, matched as a substring of the lower-cased launch value: a display name, a path, or a
// bundle id (com.agilebits.onepassword7). Best-effort: the list is not exhaustive.
export const DENIED_APPS = [
  'terminal', 'konsole', 'xterm', 'kitty', 'alacritty', 'tilix', 'terminator', 'wezterm', 'iterm', 'ghostty', 'ptyxis',
  'gnome-console', 'kgx', 'powershell', 'pwsh', 'cmd.exe', 'windowsterminal',
  'bitwarden', 'keepass', 'keeper', '1password', 'onepassword', 'agilebits', 'lastpass', 'dashlane', 'enpass', 'nordpass',
  'roboform', 'protonpass',
];
// Short terminal names that would match too much as substrings: compared with the last path segment, without .app or .exe.
export const DENIED_APP_NAMES = ['foot', 'hyper', 'warp', 'bash', 'zsh', 'fish', 'sh', 'wt', 'cmd'];
const APP_FIELDS = ['name', 'launch_path', 'bundle_id'];
// The text-entry tools and the input field each one takes its text from (qwen-cua-driver contract: type_text, paste and set_value).
const TEXT_FIELDS = { type_text: 'text', paste: 'text', set_value: 'value' };

function isDeniedApp(value) {
  const lower = value.toLowerCase();
  if (DENIED_APPS.some(app => lower.includes(app))) return true;
  const name = lower.split(/[\\/]/).pop().replace(/\.(?:app|exe)$/, '');
  return DENIED_APP_NAMES.includes(name);
}

/** Returns the reason to deny the call, or null when the call is allowed. */
export function computerGuardReason(data) {
  const toolName = data?.tool_name;
  if (!isComputerTool(toolName)) return null;
  const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};

  const action = toolName.slice(toolName.lastIndexOf('__') + 2);
  if (action === 'launch_app') {
    for (const field of APP_FIELDS) {
      const value = input[field];
      if (typeof value === 'string' && isDeniedApp(value)) {
        return 'OMC computer guard: launching a terminal or a password manager is not allowed.';
      }
    }
  }

  const textField = Object.hasOwn(TEXT_FIELDS, action) ? TEXT_FIELDS[action] : undefined;
  const text = textField ? input[textField] : undefined;
  if (typeof text === 'string' && maskHighConfidenceSecrets(text) !== text) {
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
