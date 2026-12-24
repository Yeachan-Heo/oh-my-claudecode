#!/usr/bin/env node

/**
 * OMC Context Guard Hook (Stop)
 *
 * Suggests session refresh when context usage exceeds a warning threshold.
 * This complements persistent-mode.mjs — it fires BEFORE modes like Ralph
 * or Ultrawork process the stop, providing an early warning.
 *
 * Configurable via OMC_CONTEXT_GUARD_THRESHOLD env var (default: 75%).
 * Set OMC_SKIP_HOOKS=context-guard-stop to disable this guard.
 *
 * When the context check continues and OMC_CONTENT_RULES=1, this hook also runs the content rules' Stop block
 * (final-text rules, scripts/lib/content-rules.mjs). The skip switch above disables that step too.
 *
 * Safety rules:
 *   - Never block context_limit stops (would cause compaction deadlock)
 *   - Never block user-requested stops (respect Ctrl+C / cancel)
 *   - Max 2 blocks per transcript (retry guard prevents infinite loops)
 *
 * Hook output:
 *   - { decision: "block", reason: "..." } when context too high
 *   - { continue: true, suppressOutput: true } otherwise
 */

import console from 'node:console';
import process from 'node:process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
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
// never true and the guard silently stopped blocking. Only accept a whole
// percentage below the critical fail-open point; anything else uses the default.
function readThresholdEnv(raw) {
  if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw.trim())) return DEFAULT_THRESHOLD;
  const parsed = Number(raw.trim());
  return parsed >= 1 && parsed < CRITICAL_THRESHOLD ? parsed : DEFAULT_THRESHOLD;
}

const THRESHOLD = readThresholdEnv(process.env.OMC_CONTEXT_GUARD_THRESHOLD);
const MAX_BLOCKS = 2;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const GIT_PROBE_TIMEOUT_MS = 1000;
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
 * Retry guard: track how many times we've blocked this transcript.
 * Prevents infinite block loops by capping at MAX_BLOCKS.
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

function getBlockCount(sessionId) {
  if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) return 0;
  const guardFile = getGuardFilePath(sessionId);
  try {
    if (existsSync(guardFile)) {
      const data = JSON.parse(readFileSync(guardFile, 'utf-8'));
      return data.blockCount || 0;
    }
  } catch { /* ignore */ }
  return 0;
}

function incrementBlockCount(sessionId) {
  if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) return;
  const guardFile = getGuardFilePath(sessionId);
  try {
    let count = 0;
    if (existsSync(guardFile)) {
      const data = JSON.parse(readFileSync(guardFile, 'utf-8'));
      count = data.blockCount || 0;
    }
    writeFileSync(guardFile, JSON.stringify({ blockCount: count + 1 }), { mode: 0o600 });
  } catch { /* ignore */ }
}

function buildStopRecoveryAdvice(contextPercent, blockCount) {
  const severity = contextPercent >= 90 ? 'CRITICAL' : 'HIGH';
  return `[OMC ${severity}] Context at ${contextPercent}% (threshold: ${THRESHOLD}%). ` +
    `Run /compact immediately before continuing. If /compact cannot complete, ` +
    `stop spawning new agents and recover in a fresh session using existing checkpoints ` +
    `(.omc/state, .omc/notepad.md). (Block ${blockCount}/${MAX_BLOCKS})`;
}

// The context check's stop decision: a block once the context is high, otherwise CONTINUE. Errors continue the stop.
async function contextStopDecision(data) {
  try {
    // CRITICAL: Never block context-limit stops (compaction deadlock)
    if (isContextLimitStop(data)) return CONTINUE;

    // Respect user abort
    if (isUserAbort(data)) return CONTINUE;

    const sessionId = data.session_id || data.sessionId || '';
    const rawTranscriptPath = data.transcript_path || data.transcriptPath || '';
    const transcriptPath = resolveTranscriptPath(rawTranscriptPath, data.cwd);
    const pct = (await resolveContextPercent(data, transcriptPath, data.cwd)) ?? 0;

    if (pct >= CRITICAL_THRESHOLD) return CONTINUE;

    if (pct >= THRESHOLD) {
      // Check retry guard
      const blockCount = getBlockCount(sessionId);
      if (blockCount >= MAX_BLOCKS) {
        // Already blocked enough times — let it through
        return CONTINUE;
      }

      incrementBlockCount(sessionId);

      return { decision: 'block', reason: buildStopRecoveryAdvice(pct, blockCount + 1) };
    }

    return CONTINUE;
  } catch {
    // On any error, allow stop (never block on hook failure)
    return CONTINUE;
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
    let output = await contextStopDecision(data);

    // Content rules (OMC_CONTENT_RULES=1) run only when the context check continues; the module is loaded only then.
    if (!output.decision && process.env.OMC_CONTENT_RULES === '1') {
      const { stopContentBlock } = await import('./lib/content-rules.mjs');
      output = (await stopContentBlock(data)) ?? output;
    }

    console.log(JSON.stringify(output));
  } catch {
    // On any error, allow stop (never block on hook failure)
    console.log(JSON.stringify(CONTINUE));
  }
}

main();
