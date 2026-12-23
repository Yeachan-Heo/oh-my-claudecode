#!/usr/bin/env node
/**
 * PreToolUse guard for the computer-use tools of the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1). It denies two calls:
 * launch_app of a terminal or a password manager, and a text-typing tool whose text holds a credential by its form. The reason never
 * repeats the text. Any error allows the call.
 */
import { pathToFileURL } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { maskHighConfidenceSecrets } from './lib/jev-mask.mjs';
import { computerUseEnabled, isComputerTool } from './lib/computer-use.mjs';

// Matched as a substring of the lower-case application name: terminals and password managers with long names.
export const DENIED_APPS = [
  'terminal', 'konsole', 'xterm', 'kitty', 'alacritty', 'tilix', 'terminator', 'wezterm', 'iterm', 'powershell', 'ghostty', 'ptyxis',
  'urxvt', 'org.gnome.console', 'gnome-console', 'windowsterminal', 'bitwarden', 'keepass', '1password', 'onepassword',
  'agilebits', 'lastpass', 'dashlane', 'enpass', 'nordpass', 'roboform', 'protonpass', 'proton pass', 'proton-pass', 'me.proton.pass',
  'dev.warp.', 'co.zeit.hyper',
];
// Matched at the start of a word: keeper denies Keeper, but not Bookkeeper or Timekeeper.
const DENIED_WORD_STARTS = [/\bkeeper/];
// Short names: matched only as the whole program name (the last part of the path, without a .exe suffix), so 'foot' does not deny
// 'footage'.
export const DENIED_PROGRAMS = ['cmd', 'pwsh', 'foot', 'kgx', 'bash', 'zsh', 'fish', 'sh', 'hyper', 'warp', 'wt'];
const APP_FIELDS = ['name', 'launch_path', 'bundle_id'];
// The driver tools that type text, and the fields that hold the text.
const TEXT_TOOLS = /(?:type_text|type_text_chars|set_value|paste)$/;
const TEXT_FIELDS = ['text', 'value'];

// The program name of a launch value: quotes, the directory and the .exe suffix are dropped.
const programName = (value) => value.replace(/["']/g, '').trim().split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
// Checks the whole value, and each prefix that ends before a space: a path may hold spaces, and the program may take arguments,
// as in `"C:\...\cmd.exe" /c dir`.
const isDeniedApp = (value) => {
  const lower = value.toLowerCase();
  if (DENIED_APPS.some(app => lower.includes(app))) return true;
  if (DENIED_WORD_STARTS.some(pattern => pattern.test(lower))) return true;
  const ends = [value.length, ...[...value.matchAll(/\s/g)].map(space => space.index)];
  return ends.some(end => DENIED_PROGRAMS.includes(programName(value.slice(0, end))));
};

/** Returns the reason to deny the call, or null when the call is allowed. */
export function computerGuardReason(data) {
  const toolName = data?.tool_name;
  if (!isComputerTool(toolName)) return null;
  const input = data.tool_input && typeof data.tool_input === 'object' ? data.tool_input : {};

  if (/launch_app$/.test(toolName)) {
    for (const field of APP_FIELDS) {
      const value = input[field];
      if (typeof value === 'string' && isDeniedApp(value)) {
        return 'OMC computer guard: launching a terminal or a password manager is not allowed.';
      }
    }
  }

  if (TEXT_TOOLS.test(toolName)) {
    const typed = TEXT_FIELDS.map(field => input[field]).filter(value => typeof value === 'string');
    if (typed.some(value => maskHighConfidenceSecrets(value) !== value)) {
      return 'OMC computer guard: the text looks like a credential, so it was not typed.';
    }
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
