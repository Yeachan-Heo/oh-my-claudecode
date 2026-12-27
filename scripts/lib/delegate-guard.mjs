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
import { lstatSync, mkdirSync, readlinkSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyDelegateTool, DELEGATE_CONFIG_RELATIVE_PATH, findDelegateConfigPath, readDelegateConfig } from './delegate-config.mjs';
import { appendRegularFile } from './regular-file.mjs';
import { walkKernelPath, WRITE_TOOLS } from './kernel-path.mjs';
import { resolveJevLogMaxBytes, rotateJevLog } from '../jev-resolve.mjs';
import { SANDBOX_TOOL_PATTERN, sandboxRuns } from './sandbox-guard.mjs';
// The oc_path parser comes from the built dist/ tree, which may be missing (a source checkout or an install without the build).
// The guard then still runs and refuses oc_path set without dryRun true, since it cannot tell whether that call writes the delegate
// file. The failed import stays here, so the hook's import of this module never fails on it.
const OC_PATH_MODULE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'tools', 'oc-path', 'oc-path.js');
const ocPathModule = await import(pathToFileURL(OC_PATH_MODULE).href).catch(() => null);
const parseOcPath = typeof ocPathModule?.parseOcPath === 'function' ? ocPathModule.parseOcPath : null;

const LEVEL_1_SEND_REASON = '[DELEGATE] level 1 allows read and draft only';
const JOURNALED_CLASSES = new Set(['send', 'draft', 'admin', 'hardBlock']);
const SHELL_TOOLS = new Set(['Bash', 'Monitor', 'PowerShell']);
const DELEGATE_FILE_NAME = 'delegate.jsonc';
const DELEGATE_FILE_SUFFIX = (sep + DELEGATE_CONFIG_RELATIVE_PATH).toLowerCase();
const OC_PATH_TOOL = /(^|__)oc_path$/;
const AST_GREP_REPLACE_TOOL = /(^|__)ast_grep_replace$/;
const LSP_REPLACE_SYMBOL_TOOL = /(^|__)lsp_replace_symbol$/;
const LSP_RENAME_TOOL = /(^|__)lsp_rename$/;
const DELEGATE_FILE_REASON = '[DELEGATE] the delegate file .omc/delegate.jsonc is changed outside the session only. A shell command that names it is refused too, even to read it: read the file with the Read tool.';

const OC_PATH_PARSER_MISSING_REASON = '[DELEGATE] oc_path set without dryRun true is refused: the oc_path parser is not built (dist/tools/oc-path/oc-path.js is missing), so the guard cannot tell whether the call writes the delegate file. Build the package, or preview with dryRun true.';

// A write tool aimed at the delegate file, or a shell tool (Bash, Monitor, PowerShell, sandbox_run, sandbox_batch) whose command or
// program names it, in any case: the file
// is changed outside the session only. A write target is refused when the path as written ends in .omc/delegate.jsonc, when the
// kernel reaches a path that does (links followed, and the file need not exist yet), or when it reaches the same file as the delegate
// file that governs the session (findDelegateConfigPath, expanded the same way). When the walk fails, the path as written is compared.
// `writeTargets` are the absolute targets the hook reads from the patch, text and conflict_resolve tools. The tools that name
// their file in the input are read by namedWriteTargets.
// The shell match is by name only: a command that reaches the file another way is not caught, and the permission rules are
// the boundary there.
// The files a call of oc_path, ast_grep_replace or lsp_replace_symbol writes, named in its input, as absolute paths. A call that
// writes nothing names none. oc_path writes only for action set without dryRun true (src/tools/oc-path/tool-run.ts); its file is
// read with the parser the tool uses (parseOcPath), and an address that does not parse writes nothing. ast_grep_replace previews
// unless dryRun is false (src/tools/ast-tools.ts: dryRun defaults to true) and writes the path it is given. lsp_replace_symbol
// writes its file (it refuses unless OMC_LSP_APPLY=1, which the hook does not read).
// lsp_rename writes the files its edit names when apply is true (the same gate, not read by the hook): its file argument is the
// target, and the other files the server returns are not followed.
// The oc_path branch reads parseOcPath; without the parser the call is refused before this runs (delegateGuardDenial), and a
// failed read yields no target.
function namedWriteTargets(toolName, input, cwd) {
  if (OC_PATH_TOOL.test(toolName)) {
    if (input.action !== 'set' || input.dryRun === true || typeof input.address !== 'string') return [];
    try {
      return [resolve(cwd, parseOcPath(input.address).file)];
    } catch {
      return [];
    }
  }
  if (AST_GREP_REPLACE_TOOL.test(toolName)) {
    if (input.dryRun === undefined || input.dryRun) return [];
    return typeof input.path === 'string' ? [resolve(cwd, input.path)] : [];
  }
  if (LSP_REPLACE_SYMBOL_TOOL.test(toolName)) return typeof input.file === 'string' ? [resolve(cwd, input.file)] : [];
  if (LSP_RENAME_TOOL.test(toolName)) return input.apply && typeof input.file === 'string' ? [resolve(cwd, input.file)] : [];
  return [];
}

const LINK_HOPS = 40;

/** The path a chain of symlinks points at, read one link at a time, for a link whose target does not exist. */
function danglingLinkTarget(path) {
  let current = path;
  for (let hop = 0; hop < LINK_HOPS; hop++) {
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      return current;
    }
    if (!stat.isSymbolicLink()) return current;
    current = resolve(dirname(current), readlinkSync(current));
  }
  return current;
}

/** True when both paths name one existing file by device and inode (a hard link, or a symlink that reaches it). */
function sameFile(a, b) {
  try {
    const left = statSync(a);
    const right = statSync(b);
    return left.ino !== 0 && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function namesDelegateFile(toolName, data, cwd, writeTargets) {
  const input = data?.tool_input ?? data?.toolInput ?? {};
  if (SHELL_TOOLS.has(toolName)) return typeof input.command === 'string' && input.command.toLowerCase().includes(DELEGATE_FILE_NAME);
  if (SANDBOX_TOOL_PATTERN.test(toolName)) return sandboxRuns(toolName, input).some((run) => run.code.toLowerCase().includes(DELEGATE_FILE_NAME));
  const own = WRITE_TOOLS.has(toolName) ? input.file_path ?? input.notebook_path : undefined;
  const targets = [...(typeof own === 'string' ? [resolve(cwd, own)] : []), ...namedWriteTargets(toolName, input, cwd), ...writeTargets];
  const project = join(cwd, DELEGATE_CONFIG_RELATIVE_PATH);
  return targets.some((path) => {
    const reached = (walkKernelPath(path, cwd) ?? danglingLinkTarget(path)).toLowerCase();
    if (path.toLowerCase().endsWith(DELEGATE_FILE_SUFFIX) || reached.endsWith(DELEGATE_FILE_SUFFIX)) return true;
    const governing = findDelegateConfigPath(cwd);
    if (governing !== null && reached === (walkKernelPath(governing, cwd) ?? governing).toLowerCase()) return true;
    // A hard link has the inode of the delegate file under another name; compare the files, not the strings.
    return [project, governing].some((file) => file !== null && sameFile(path, file));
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
  const input = data?.tool_input ?? data?.toolInput ?? {};
  if (parseOcPath === null && OC_PATH_TOOL.test(toolName) && input.action === 'set' && input.dryRun !== true) return OC_PATH_PARSER_MISSING_REASON;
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
