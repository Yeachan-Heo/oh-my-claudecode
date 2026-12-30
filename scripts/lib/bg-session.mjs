/* global process */
/**
 * Starting and resuming background Claude Code sessions (`claude --bg`), shared by the Jev session launcher
 * (scripts/jev-session.mjs) and the session coordinator (src/coordinator/). Nothing here decides a model or a route:
 * the callers pass the argv parts they decided.
 */
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readRegularFile } from './regular-file.mjs';
import { jevSessionStrict } from './jev-session-strict.mjs';

// Default start directory: --cwd, then CLAUDE_PROJECT_DIR, then the working directory of the process CLAUDE_PID (Linux: /proc/<pid>/cwd; other systems skip it), then process.cwd().
// Claude Code does not export CLAUDE_PROJECT_DIR to the Bash tool, but exports CLAUDE_PID: the launcher called from a session inherits that session's project, not whatever `cd` the caller made.
export function resolveStartDir({ cwdArg, env = process.env, platform = process.platform } = {}) {
  const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
  if (cwdArg) return { dir: resolve(cwdArg), source: 'argument' };
  if (env.CLAUDE_PROJECT_DIR && isDir(env.CLAUDE_PROJECT_DIR)) return { dir: resolve(env.CLAUDE_PROJECT_DIR), source: 'CLAUDE_PROJECT_DIR' };
  if (platform === 'linux' && /^[1-9][0-9]*$/.test(String(env.CLAUDE_PID || ''))) {
    try {
      const target = readlinkSync(`/proc/${env.CLAUDE_PID}/cwd`);
      if (!target.endsWith(' (deleted)') && isDir(target)) return { dir: resolve(target), source: 'CLAUDE_PID' };
    } catch { /* no such process, no access, or not Linux procfs: next link of the chain */ }
  }
  return { dir: resolve(process.cwd()), source: 'process' };
}

// A linked worktree that its main repository does not list (a forged .git file) adds no trust: the walk keeps to the real ancestors.
// The common repository lists a worktree as <common>/worktrees/<id>, and that directory's back-link names the worktree's .git file.
// 'listed': the back-link names this .git file. 'forged': no listing, or the back-link names another path (also a moved worktree): no trust.
// 'unverified': the listing exists but its back-link file is missing or unreadable: unclear, so the start goes on.
function worktreeListing(gitdirAbs, common, gitEntry) {
  let admin;
  let backLink;
  try {
    admin = realpathSync(gitdirAbs);
    backLink = readRegularFile(join(admin, 'gitdir')).trim();
  } catch { return 'unverified'; }
  let listing = null;
  try { listing = realpathSync(join(common, 'worktrees')); } catch { /* no listing directory */ }
  if (dirname(admin) !== listing) return 'forged';
  let target;
  try { target = realpathSync(resolve(admin, backLink)); } catch { return 'forged'; } // the back-link names a path that does not exist
  return target === realpathSync(gitEntry) ? 'listed' : 'forged';
}

// The directories whose trust flag can count, or the reason the answer is unknown. Released (strict off): the directory as given and its
// real path, each walked up to the root, and the main repository of every linked worktree on the way. Strict: the real path is walked (a
// symbolic link is followed, so a link inside a trusted directory does not inherit that trust), the directory as given is a trust key, and
// a linked worktree counts only when its main repository lists it (worktreeListing).
function trustCandidates(dir, strict) {
  const norm = (p) => String(p).replace(/\\/g, '/');
  const candidates = new Set();
  const forms = new Set();
  if (strict) {
    candidates.add(norm(resolve(dir))); // the directory as given: a trust key may name a symbolic link's own path
    let start = resolve(dir); // a missing directory keeps its plain path
    try { start = realpathSync(dir); } catch { /* no such directory */ }
    forms.add(start);
  } else {
    forms.add(resolve(dir));
    try { forms.add(realpathSync(dir)); } catch { /* the form without symlinks is only an addition */ }
  }
  for (const form of forms) {
    for (let current = form; ; current = dirname(current)) {
      candidates.add(norm(current));
      const gitEntry = join(current, '.git');
      let gitStat = null;
      try { gitStat = lstatSync(gitEntry); } catch { /* no .git here */ }
      if (gitStat && gitStat.isFile()) { // a linked worktree (or a submodule): the trust key may be the main repository, which is not an ancestor
        const gitdir = /^gitdir:\s*(.+)$/m.exec(readRegularFile(gitEntry))?.[1]?.trim();
        if (!gitdir) return { unknown: 'worktree-unresolved' };
        const gitdirAbs = resolve(current, gitdir);
        const common = resolve(gitdirAbs, readRegularFile(join(gitdirAbs, 'commondir')).trim());
        const listing = strict ? worktreeListing(gitdirAbs, common, gitEntry) : 'listed';
        if (listing === 'unverified') return { unknown: 'worktree-unverified' };
        if (listing === 'listed') candidates.add(norm(dirname(common)));
      }
      if (dirname(current) === current) break;
    }
  }
  return { candidates };
}

// Trust check before the start. Source of the rule: the Claude Code binary, the trust predicate and its helpers:
//   the trust is the flag projects[<path>].hasTrustDialogAccepted of the global config <CLAUDE_CONFIG_DIR or home>/.claude.json; <path> is the repository root of the directory (else the directory);
//   when there is no exact hit the ancestors are walked (inside a repository only up to its root; outside one up to /), so trust of a parent covers its subdirectories;
//   CLAUDE_CODE_SANDBOXED means always trusted, CLAUDE_CODE_IGNORE_PERSISTED_TRUST means no persisted flag counts; the trust of the home directory is session-only in the host.
// This check is deliberately more permissive than the host: it answers `untrusted` only when the config file is readable AND neither the directory, nor any ancestor, nor the main repository
// of a linked worktree has the flag (with OMC_JEV_SESSION_STRICT=1 a linked worktree counts only when its main repository lists it, and the walk follows the real path only; by default the given path and its real path are both walked). Anything unclear (no or unreadable file, a legacy .config.json, a custom OAuth config, a worktree whose back-link is missing or whose main repository cannot be resolved) answers `unknown` and the start goes on.
export function checkTrust(dir, env = process.env) {
  try {
    if (env.CLAUDE_CODE_SANDBOXED || env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST || env.CLAUDE_CODE_CUSTOM_OAUTH_URL) return { verdict: 'unknown', reason: 'host-env' };
    const configDir = env.CLAUDE_CONFIG_DIR || homedir();
    for (const legacy of [join(configDir, '.config.json'), join(homedir(), '.config.json')]) if (existsSync(legacy) && statSync(legacy).size > 0) return { verdict: 'unknown', reason: 'legacy-config' };
    const configFile = join(configDir, '.claude.json');
    if (!existsSync(configFile)) return { verdict: 'unknown', reason: 'no-config', configFile };
    const config = JSON.parse(readRegularFile(configFile));
    if (!config || typeof config !== 'object' || !config.projects || typeof config.projects !== 'object') return { verdict: 'unknown', reason: 'no-projects', configFile };
    const found = trustCandidates(dir, jevSessionStrict(env));
    if (found.unknown) return { verdict: 'unknown', reason: found.unknown, configFile };
    const trustedAt = [...found.candidates].find((p) => config.projects[p]?.hasTrustDialogAccepted);
    return trustedAt ? { verdict: 'trusted', trustedAt, configFile } : { verdict: 'untrusted', configFile };
  } catch (error) {
    return { verdict: 'unknown', reason: `error: ${String(error?.message || error).slice(0, 80)}` };
  }
}

// A durable directory: `env` of a settings file is read live, so a deleted file could take the role away mid-session.
// The name is unique (a timestamp and a random part), so two starts of one name in one millisecond never share a file.
export function settingsPathFor({ dir, name }) {
  const slug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'session';
  return join(dir, `${slug}-${Date.now()}-${randomUUID().slice(0, 8)}.json`);
}

// Writes the settings file of a background session: the `env` block (the role variables, the advisor switch, and extraEnv),
// plus the hooks, disableAllHooks (written only when the caller gives it), the permissions and the autoMode block (its classifier environment) the caller gives. The file is created with mode 0600 and never overwrites another session's file.
// JSON.stringify leaves out undefined keys, so a caller without a name gets no OMC_SESSION_NAME.
export function writeSettings(path, { name, role, coordinator, noAdvisor, extraEnv = {}, hooks, disableAllHooks, model, permissions, autoMode }) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const sessionEnv = { OMC_SESSION_ROLE: role, OMC_SESSION_NAME: name, ...(coordinator ? { OMC_SESSION_COORDINATOR: coordinator } : {}), ...(noAdvisor ? { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' } : {}), ...extraEnv };
  const body = { env: sessionEnv, ...(model ? { model } : {}), ...(hooks ? { hooks } : {}), ...(disableAllHooks !== undefined ? { disableAllHooks } : {}), ...(permissions ? { permissions } : {}), ...(autoMode ? { autoMode } : {}) };
  writeFileSync(path, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  return path;
}

export const quote = (a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a);

// The short id of a started session: the `backgrounded · <id>` line the host prints.
export const BACKGROUND_ID_PATTERN = /backgrounded\s*[\u00b7.]\s*([0-9a-f]{6,})\b/i;
export function parseBackgroundId(output) {
  return BACKGROUND_ID_PATTERN.exec(String(output))?.[1] ?? null;
}

// A free-text value the host CLI would read as an option (a leading dash). The callers refuse these first; this is the last check before a spawn.
const OPTION_LIKE = /^\s*-/;
function optionLikeArgument({ prompt, name, model, worktree }) {
  const values = [prompt, name, model, worktree].filter((value) => typeof value === 'string');
  return values.some((value) => OPTION_LIKE.test(value)) ? { status: null, error: new Error('a prompt, name, model or worktree that starts with "-" is read as an option of the host CLI'), output: '', id: null } : null;
}

// Runs the claude command (the starter) with the given argv. The output is stdout and stderr together; the id is the short id of the
// `backgrounded` line, or null. A spawn error comes back as `error`, never thrown. maxBuffer bounds stdout and stderr of the command.
export function runBackgroundCommand({ starter, argv, cwd, env, timeout = 120_000, maxBuffer = 1024 * 1024 }) {
  const started = spawnSync(starter, argv, { cwd, encoding: 'utf8', timeout, env, maxBuffer });
  const output = `${started.stdout || ''}${started.stderr || ''}`;
  return { status: started.status, error: started.error ?? null, output, id: parseBackgroundId(output) };
}

// A new background session: `<starter> --bg --name <name> [--model m] [--effort e] [--permission-mode p] [--worktree [name]] [--settings <file>] "<prompt>"`.
export function startBackgroundSession({ starter, cwd, env, name, prompt, settingsFile, permissionMode, model, effort, worktree }) {
  const refused = optionLikeArgument({ prompt, name, model, worktree });
  if (refused) return refused;
  const argv = ['--bg', '--name', name];
  if (model) argv.push('--model', model);
  if (effort) argv.push('--effort', effort);
  if (permissionMode) argv.push('--permission-mode', permissionMode);
  if (worktree) argv.push('--worktree', ...(typeof worktree === 'string' ? [worktree] : []));
  if (settingsFile) argv.push('--settings', settingsFile);
  argv.push(prompt);
  return runBackgroundCommand({ starter, argv, cwd, env });
}

// A new turn in an existing background session: `<starter> --bg --resume <full session id> [--settings <file>] "<prompt>"`.
// The host continues the session under the same id or, when it cannot, starts a copy and prints a `note:` line.
export function resumeBackgroundSession({ starter, cwd, env, sessionId, prompt, settingsFile }) {
  const refused = optionLikeArgument({ prompt });
  if (refused) return refused;
  const argv = ['--bg', '--resume', sessionId];
  if (settingsFile) argv.push('--settings', settingsFile);
  argv.push(prompt);
  return runBackgroundCommand({ starter, argv, cwd, env });
}
