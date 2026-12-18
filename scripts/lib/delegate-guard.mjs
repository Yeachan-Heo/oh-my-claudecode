/**
 * The delegate guard of the PreToolUse hook (opt-in: OMC_DELEGATE=1). It refuses a send call on level 1 and a hard block on
 * every level; level 2 send gives no decision here, the native ask rule of the permissions asks. A call outside the classes
 * gives no decision. A delegate file that exists but cannot be read passes the call: the guard opens on a read error and
 * never refuses on its own failure. An invalid delegate file refuses every call, with the findings, until it is fixed.
 * The permission rules that `omc delegate init` prints are the second line of defence, for calls the hook does not see.
 */

import { classifyDelegateTool, readDelegateConfig } from './delegate-config.mjs';

const LEVEL_1_SEND_REASON = '[DELEGATE] level 1 allows read and draft only';

/**
 * The refusal text for a call of the tool `toolName`, or null when the guard gives no decision. `data` is the hook input;
 * `cwd` is the working directory of the session, where the delegate file is read.
 */
export function delegateGuardDenial(toolName, data, { cwd }) {
  let loaded;
  try {
    loaded = readDelegateConfig(cwd);
  } catch {
    return null;
  }
  if (!loaded.exists) return null;
  if (loaded.config === null) {
    return `[DELEGATE] .omc/delegate.jsonc is invalid: ${loaded.findings.join('; ')}`;
  }
  const config = loaded.config;
  const klass = classifyDelegateTool(config, toolName);
  if (klass === 'hardBlock') return `[DELEGATE] "${toolName}" is a hard block and is never allowed`;
  if (klass === 'send' && config.level === 1) return LEVEL_1_SEND_REASON;
  return null;
}
