/**
 * `omc factcheck`: checks the claims file of a run (`--claims`) and reads the readiness of the sentinel log (`readiness`).
 * Both work on the project root of the current directory: the git worktree root, or the directory itself outside git.
 * A run with guards.sentinel.enabled true also appends one row to the sentinel log of that root.
 */
import { readFileSync } from 'fs';
import { runFactcheck } from '../../hooks/factcheck/index.js';
import { loadGuardsConfig } from '../../hooks/factcheck/config.js';
import { analyzeLog, appendSentinelRun, sentinelLogPath } from '../../hooks/factcheck/sentinel.js';
import type { FactcheckResult } from '../../hooks/factcheck/types.js';
import { getWorktreeRoot } from '../../lib/worktree-paths.js';
import { checkSentinelReadiness } from '../../team/sentinel-gate.js';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The project root of a directory: its git worktree root, or the directory itself outside git. */
function projectRootFor(cwd: string): string {
  return getWorktreeRoot(cwd) ?? cwd;
}

/** Reads a claims file; it must hold one JSON object. Throws with the file name in the message. */
function readClaimsFile(claimsPath: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(claimsPath, 'utf8');
  } catch (error) {
    throw new Error(`cannot read ${claimsPath}: ${errorText(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${claimsPath} is not valid JSON: ${errorText(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${claimsPath} must hold one JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * The reason of a sentinel row: the check codes and severities of the mismatches, or a PASS note, so every row carries a reason.
 * Details stay out: the sentinel analyzer counts a reason that contains "timeout" as a timed-out run, and a file name can contain it.
 */
function reasonOf(result: FactcheckResult): string {
  if (result.mismatches.length === 0) return `factcheck ${result.verdict}: no mismatches`;
  return result.mismatches.map(mismatch => `${mismatch.check} ${mismatch.severity}`).join('; ');
}

/**
 * Runs `omc factcheck --claims <file>`. Exit code 0 for PASS and WARN, 1 for FAIL, an unreadable file or a log that cannot be written.
 */
export function factcheckClaimsCommand(claimsPath: string): number {
  let claims: Record<string, unknown>;
  try {
    claims = readClaimsFile(claimsPath);
  } catch (error) {
    console.error(`omc factcheck: ${errorText(error)}`);
    return 1;
  }

  const cwd = process.cwd();
  const root = projectRootFor(cwd);
  const startedAt = Date.now();
  const result = runFactcheck(claims, { workspace: root, runtimeCwd: cwd });

  console.log(`${result.verdict} (mode ${result.mode})`);
  for (const mismatch of result.mismatches) {
    console.log(`  [${mismatch.check}] ${mismatch.severity}: ${mismatch.detail}`);
  }
  for (const note of result.notes) console.log(`  note: ${note}`);

  if (loadGuardsConfig(root).sentinel.enabled) {
    try {
      appendSentinelRun(root, {
        ts: new Date().toISOString(),
        verdict: result.verdict,
        reason: reasonOf(result),
        runtime: { timed_out: false, global_timeout: false, duration_ms: Date.now() - startedAt },
      });
    } catch (error) {
      console.error(`omc factcheck: cannot write the sentinel log: ${errorText(error)}`);
      return 1;
    }
  }

  return result.verdict === 'FAIL' ? 1 : 0;
}

/**
 * Runs `omc factcheck readiness`. Exit code 0 when the log is ready or the sentinel guard is off, 1 when it is not ready.
 */
export function factcheckReadinessCommand(): number {
  const root = projectRootFor(process.cwd());
  const logPath = sentinelLogPath(root);
  const gate = checkSentinelReadiness({ logPath, workspace: root });

  if (gate.skipped) {
    console.log('sentinel guard is off (guards.sentinel.enabled is not true): nothing to check');
    return 0;
  }
  if (gate.ready) {
    console.log(`sentinel ready: ${logPath}`);
    return 0;
  }

  console.log(`sentinel not ready: ${logPath}`);
  for (const blocker of gate.blockers) console.log(`  ${blocker}`);
  if (analyzeLog(logPath).total_runs === 0) {
    console.log('  the log holds no runs yet: record one with `omc factcheck --claims <file>` from the project root');
  }
  return 1;
}
