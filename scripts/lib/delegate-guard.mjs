/**
 * The delegate guard of the PreToolUse hook (opt-in: OMC_DELEGATE=1). It refuses a send call on level 1, a hard block on
 * every level, and any write to the delegate file; level 2 send gives no decision here, the native ask rule of the permissions asks. A call outside the classes
 * gives no decision. A delegate file that exists but cannot be read passes the call: the guard opens on a read error and
 * never refuses on its own failure. An invalid delegate file refuses every call, with the findings, until it is fixed.
 * The permission rules that `omc delegate init` prints are the second line of defence, for calls the hook does not see.
 *
 * The audit journal `<state dir>/delegate/audit.jsonl` takes one row per call of the send, draft, admin and hard-block
 * classes (not read). A row holds the time, the session, the tool name, the class, the level, the decision (deny, ask or
 * pass) and a SHA-256 of the tool input; the input itself is never written. It is skipped when the file sets audit false,
 * and a failed write never changes the decision. Rotation follows OMC_JEV_LOG_MAX_MB like the Jev logs.
 */

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { classifyDelegateTool, DELEGATE_CONFIG_RELATIVE_PATH, findDelegateConfigPath, readDelegateConfig } from './delegate-config.mjs';
import { appendRegularFile } from './regular-file.mjs';
import { walkKernelPath, WRITE_TOOLS } from './kernel-path.mjs';
import { resolveJevLogMaxBytes, rotateJevLog } from '../jev-resolve.mjs';

const LEVEL_1_SEND_REASON = '[DELEGATE] level 1 allows read and draft only';
const JOURNALED_CLASSES = new Set(['send', 'draft', 'admin', 'hardBlock']);
const SHELL_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell']);
const DELEGATE_FILE_NAME = 'delegate.jsonc';
const DELEGATE_FILE_SUFFIX = (sep + DELEGATE_CONFIG_RELATIVE_PATH).toLowerCase();
const DELEGATE_FILE_REASON = '[DELEGATE] the delegate file .omc/delegate.jsonc is changed outside the session only. A shell command that names it is refused too, even to read it: read the file with the Read tool.';

// A write tool aimed at the delegate file, or a shell tool (Bash, Monitor, PowerShell) whose command names it, in any case: the file
// is changed outside the session only. A write target is refused when the path as written ends in .omc/delegate.jsonc, when the
// kernel reaches a path that does (links followed, and the file need not exist yet), or when it reaches the same file as the delegate
// file that governs the session (findDelegateConfigPath, expanded the same way). When the walk fails, the path as written is compared.
// `writeTargets` are the absolute targets the hook reads from every other writer (patch, text and conflict_resolve tools).
// The shell match is by name only: a command that reaches the file another way is not caught, and the permission rules are
// the boundary there.
function namesDelegateFile(toolName, data, cwd, writeTargets) {
  const input = data?.tool_input ?? data?.toolInput ?? {};
  if (SHELL_TOOLS.has(toolName)) return typeof input.command === 'string' && input.command.toLowerCase().includes(DELEGATE_FILE_NAME);
  const own = WRITE_TOOLS.has(toolName) ? input.file_path ?? input.notebook_path : undefined;
  const targets = typeof own === 'string' ? [resolve(cwd, own), ...writeTargets] : writeTargets;
  return targets.some((path) => {
    const reached = (walkKernelPath(path, cwd) ?? path).toLowerCase();
    if (path.toLowerCase().endsWith(DELEGATE_FILE_SUFFIX) || reached.endsWith(DELEGATE_FILE_SUFFIX)) return true;
    const governing = findDelegateConfigPath(cwd);
    if (governing === null) return false;
    return reached === (walkKernelPath(governing, cwd) ?? governing).toLowerCase();
  });
}

function sessionIdOf(data) {
  if (typeof data?.session_id === 'string') return data.session_id;
  if (typeof data?.sessionId === 'string') return data.sessionId;
  return null;
}

function journal({ stateDir, env, now, data, toolName, klass, level, decision }) {
  if (!stateDir) return;
  try {
    const dir = join(stateDir, 'delegate');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'audit.jsonl');
    rotateJevLog(path, resolveJevLogMaxBytes(env), now);
    const input = data?.tool_input ?? data?.toolInput ?? null;
    const row = {
      ts: now.toISOString(),
      session_id: sessionIdOf(data),
      tool_name: toolName,
      class: klass,
      level,
      decision,
      input_sha256: createHash('sha256').update(JSON.stringify(input) ?? 'null').digest('hex'),
    };
    appendRegularFile(path, `${JSON.stringify(row)}\n`);
  } catch {
    // The journal never changes a decision.
  }
}

/**
 * The refusal text for a call of the tool `toolName`, or null when the guard gives no decision. `data` is the hook input;
 * `cwd` is the working directory of the session: the delegate file is looked up from it to its working tree root; `stateDir`
 * holds the journal; `writeTargets` are the absolute paths the call writes, when the hook knows them.
 */
export function delegateGuardDenial(toolName, data, { cwd, stateDir, env = {}, now = new Date(), writeTargets = [] }) {
  if (namesDelegateFile(toolName, data, cwd, writeTargets)) return DELEGATE_FILE_REASON;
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
  if (klass === null) return null;

  let reason = null;
  if (klass === 'hardBlock') reason = `[DELEGATE] "${toolName}" is a hard block and is never allowed`;
  else if (klass === 'send' && config.level === 1) reason = LEVEL_1_SEND_REASON;
  const decision = reason !== null ? 'deny' : klass === 'send' && config.level === 2 ? 'ask' : 'pass';

  if (JOURNALED_CLASSES.has(klass) && config.audit !== false) {
    journal({ stateDir, env, now, data, toolName, klass, level: config.level, decision });
  }
  return reason;
}
