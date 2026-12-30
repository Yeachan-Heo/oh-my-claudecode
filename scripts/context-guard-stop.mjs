#!/usr/bin/env node

/**
 * OMC Context Guard Hook (Stop)
 *
 * Tells the user once per session when context usage reaches a warning threshold, so they can run /compact.
 * It never blocks a stop for context.
 * This complements persistent-mode.mjs — it fires BEFORE modes like Ralph
 * or Ultrawork process the stop, providing an early warning.
 *
 * Configurable via OMC_CONTEXT_GUARD_THRESHOLD env var (default: 75%).
 * Set OMC_SKIP_HOOKS=context-guard-stop to disable this guard.
 *
 * When OMC_CONTENT_RULES=1, this hook also runs the content rules' Stop block
 * (final-text rules, scripts/lib/content-rules.mjs). The skip switch above disables that step too.
 *
 * Safety rules:
 *   - Never react to context_limit stops (would cause compaction deadlock) or to user-requested stops (respect Ctrl+C / cancel)
 *   - The context notice is not shown at CRITICAL_THRESHOLD (95%) or above; a content rule block does not depend on the context percentage
 *   - A content rule block replaces the notice; the notice then waits for a later Stop in the session
 *
 * Hook output:
 *   - { continue: true, systemMessage: "..." } once per session, on the first Stop at or above the threshold (shown to the user)
 *   - { decision: "block", reason: "..." } only from a content rule
 *   - { continue: true, suppressOutput: true } otherwise
 */

import console from 'node:console';
import process from 'node:process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { encodeProjectPath } from './lib/encode-project-path.mjs';
import { readStdin } from './lib/stdin.mjs';
import { resolveContextPercent } from './lib/context-usage.mjs';
import { isContextLimitStop, isUserAbort } from './lib/stop-reasons.mjs';
import { yieldToDispatcher } from './lib/stop-primary.mjs';

const DEFAULT_THRESHOLD = 75;
const CRITICAL_THRESHOLD = 95;

// A malformed override (e.g. "abc") used to parse to NaN, so `pct >= NaN` was
// never true and the guard silently stopped showing the notice. Only accept a whole
// percentage below the critical fail-open point; anything else uses the default.
function readThresholdEnv(raw) {
  if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw.trim())) return DEFAULT_THRESHOLD;
  const parsed = Number(raw.trim());
  return parsed >= 1 && parsed < CRITICAL_THRESHOLD ? parsed : DEFAULT_THRESHOLD;
}

const THRESHOLD = readThresholdEnv(process.env.OMC_CONTEXT_GUARD_THRESHOLD);
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const GIT_PROBE_TIMEOUT_MS = 1000;
const GUARD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CONTINUE = { continue: true, suppressOutput: true };

function hasLocalGitMarker(startDir) {
  if (!startDir) return false;

  return existsSync(join(resolve(startDir), '.git'));
}

function runGitRevParse(args, cwd) {
  return execFileSync('git', ['rev-parse', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: GIT_PROBE_TIMEOUT_MS,
    windowsHide: true,
  }).trim();
}

/**
 * Resolve a transcript path that may be mismatched in worktree sessions (issue #1094).
 * When Claude Code runs inside .claude/worktrees/X, the encoded project directory
 * contains `--claude-worktrees-X` which doesn't exist. Strip it to find the real path.
 */
function resolveTranscriptPath(transcriptPath, cwd) {
  if (!transcriptPath) return transcriptPath;
  try {
    if (existsSync(transcriptPath)) return transcriptPath;
  } catch { /* fallthrough */ }

  // Strategy 1: Strip Claude worktree segment from encoded project directory
  const worktreePattern = /--claude-worktrees-[^/\\]+/;
  if (worktreePattern.test(transcriptPath)) {
    const resolved = transcriptPath.replace(worktreePattern, '');
    try {
      if (existsSync(resolved)) return resolved;
    } catch { /* fallthrough */ }
  }

  // Strategy 2: Detect native git worktree via git-common-dir.
  // When CWD is a linked worktree (created by `git worktree add`), the
  // transcript path encodes the worktree CWD, but the file lives under
  // the main repo's encoded path.
  const effectiveCwd = cwd || process.cwd();
  if (!hasLocalGitMarker(effectiveCwd)) return transcriptPath;

  try {
    const gitCommonDir = runGitRevParse(['--git-common-dir'], effectiveCwd);

    const absoluteCommonDir = resolve(effectiveCwd, gitCommonDir);
    const mainRepoRoot = dirname(absoluteCommonDir);

    const worktreeTop = runGitRevParse(['--show-toplevel'], effectiveCwd);

    if (mainRepoRoot !== worktreeTop) {
      const sessionFile = basename(transcriptPath);
      if (sessionFile) {
        const configDir = getClaudeConfigDir();
        const projectsDir = join(configDir, 'projects');
        if (existsSync(projectsDir)) {
          const encodedMain = encodeProjectPath(mainRepoRoot);
          const resolvedPath = join(projectsDir, encodedMain, sessionFile);
          try {
            if (existsSync(resolvedPath)) return resolvedPath;
          } catch { /* fallthrough */ }
        }
      }
    }
  } catch { /* not in a git repo or git not available — skip */ }

  return transcriptPath;
}


/**
 * Notice guard: the state file records that the context notice was already shown in this session.
 */
function getGuardFilePath(sessionId) {
  const configDir = getClaudeConfigDir();
  const guardDir = join(configDir, 'projects', '.omc-guards');
  try {
    mkdirSync(guardDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    // On Windows, concurrent hooks can throw EEXIST even with recursive:true
    if (err?.code !== 'EEXIST') throw err;
  }
  return join(guardDir, `context-guard-${sessionId}.json`);
}

function isNoticeShown(sessionId) {
  const guardFile = getGuardFilePath(sessionId);
  try {
    if (existsSync(guardFile)) {
      const data = JSON.parse(readFileSync(guardFile, 'utf-8'));
      return data.noticeShown === true;
    }
  } catch { /* ignore */ }
  return false;
}

// Guard files of sessions untouched for GUARD_MAX_AGE_MS are removed, so the guard directory does not grow forever.
// A file that cannot be read or removed is skipped; pruning never changes the notice.
function pruneOldGuards(guardDir) {
  try {
    for (const name of readdirSync(guardDir)) {
      if (!name.startsWith('context-guard-') || !name.endsWith('.json')) continue;
      const file = join(guardDir, name);
      try {
        if (Date.now() - statSync(file).mtimeMs > GUARD_MAX_AGE_MS) unlinkSync(file);
      } catch { /* skip this file */ }
    }
  } catch { /* unreadable directory: nothing to prune */ }
}

function markNoticeShown(sessionId) {
  try {
    const guardFile = getGuardFilePath(sessionId);
    writeFileSync(guardFile, JSON.stringify({ noticeShown: true }), { mode: 0o600 });
    pruneOldGuards(dirname(guardFile));
  } catch { /* ignore */ }
}

// The wording does not promise that Claude Code compacts by itself: the user may have turned that off.
function buildContextNotice(contextPercent) {
  return `[OMC] Context at ${contextPercent}%. You can run /compact now; the session continues either way.`;
}

// The context check: the notice to show once per session when the context reaches THRESHOLD, otherwise null. Never blocks.
// A session id that is missing or invalid cannot be remembered, so no notice is shown for it.
async function contextNotice(data) {
  try {
    // Context-limit stops and user aborts are never touched (compaction deadlock, respect Ctrl+C)
    if (isContextLimitStop(data)) return null;
    if (isUserAbort(data)) return null;

    const sessionId = data.session_id || data.sessionId || '';
    const rawTranscriptPath = data.transcript_path || data.transcriptPath || '';
    const transcriptPath = resolveTranscriptPath(rawTranscriptPath, data.cwd);
    const pct = (await resolveContextPercent(data, transcriptPath, data.cwd)) ?? 0;

    if (pct >= CRITICAL_THRESHOLD || pct < THRESHOLD) return null;
    if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) return null;
    if (isNoticeShown(sessionId)) return null;

    return { sessionId, text: buildContextNotice(pct) };
  } catch {
    // On any error, show nothing and let the stop continue
    return null;
  }
}

async function main() {
  if (yieldToDispatcher()) return;
  try {
    if ((process.env.OMC_SKIP_HOOKS || '').split(',').some(name => name.trim() === 'context-guard-stop')) {
      console.log(JSON.stringify(CONTINUE));
      return;
    }

    const input = await readStdin();
    const data = JSON.parse(input);
    if (process.env.OMC_KEEP_AWAKE === '1') {
      try {
        const { graceLease, touchLease, stopListsBackgroundWork, deliverSystemMessage, STOP_GRACE_SEC } = await import('./lib/keep-awake.mjs');
        // Background work runs without tool calls, so a Stop that lists it keeps the normal lease; any other Stop shortens the lease to STOP_GRACE_SEC.
        const notice = stopListsBackgroundWork(data) ? touchLease(data.session_id, 900) : graceLease(data.session_id, STOP_GRACE_SEC);
        if (notice) deliverSystemMessage(notice);
      } catch { /* keep-awake never breaks the stop hook */ }
    }
    const pending = await contextNotice(data);

    let output = CONTINUE;
    // Content rules (OMC_CONTENT_RULES=1) run on every Stop that reaches here; the module is loaded only then.
    if (process.env.OMC_CONTENT_RULES === '1') {
      const { stopContentBlock } = await import('./lib/content-rules.mjs');
      output = (await stopContentBlock(data)) ?? output;
    }

    // A content rule block wins over the notice, so the notice is recorded as shown only when it is actually sent.
    if (pending && !output.decision) {
      markNoticeShown(pending.sessionId);
      output = { continue: true, systemMessage: pending.text };
    }

    console.log(JSON.stringify(output));
  } catch {
    // On any error, allow stop (never block on hook failure)
    console.log(JSON.stringify(CONTINUE));
  }
}

main();
