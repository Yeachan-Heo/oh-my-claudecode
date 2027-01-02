/**
 * `omc ralph afk "<task>" [--verify "<command>"]...` — launch a headless,
 * narrowly-permissioned ralph session and return to the prompt.
 *
 * Reuses the factory chain's AFK link profile (scoped allowlist +
 * project,local settings) and its argv builder, so a ralph run spawned here
 * obeys the same default isolation contract as a chain link: user-level hooks
 * and settings are excluded unless OMC_AFK_INCLUDE_USER_SETTINGS=1 is set, no
 * general Bash is allowed, and only the gh/file/WebFetch surface, the
 * read-only git commands ralph's own stale-state detection needs, and exactly
 * the declared `--verify` commands are available.
 *
 * Two consequences of the default isolation shape the launch:
 * - A session with `--setting-sources project,local` cannot see
 *   plugin-bundled skills, so a `/oh-my-claudecode:ralph` prompt degrades
 *   into a plain one-shot request. The ralph skill is materialized as a
 *   PROJECT skill before launch (the chain-ring contract) and invoked as
 *   `/ralph`.
 * - The mandatory deslop pass (Step 7.5) invokes the plugin-bundled
 *   `ai-slop-cleaner` skill, which such a session equally cannot see — the
 *   pass could never complete and the loop would stall. The launch
 *   therefore injects `--no-deslop`; HITL ralph runs keep the pass.
 */

import { createHash, randomUUID } from 'crypto';
import { spawnSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import type { Command } from 'commander';
import { getSkillsDir } from '../../features/builtin-skills/skills.js';
import { getOmcRoot, validateSessionId } from '../../lib/worktree-paths.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';
import {
  baselinePath,
  diffAgainstBaseline,
  readBaseline,
  recordBaseline,
  signatureLines,
  type CommandBaseline,
} from '../../hooks/ralph/feedback-baseline.js';
import { cachedResultFor, isRememberable, readVerifyCache, verifyCachePath, writeVerifyCache, type VerifyCache } from '../../hooks/ralph/verify-cache.js';
import { currentTreeBinding, TREE_BINDING_BUDGET_MS } from '../../lib/tree-binding.js';
import { forgetPass, passKey, readPass, readRunPoint, reuseEnabled, writePass, type RunPoint } from '../../features/change-check/pass-store.js';
import { gitText, treeId } from '../../features/change-check/tree-id.js';
import { judgeRelated, relatedTestCommand } from '../../features/change-check/plan.js';
import { findPrdPath, getPrdGoverningCriteriaRevision, getPrdStatus, readPrd, readPrdFromPath } from '../../hooks/ralph/prd.js';
import { closeoutPath, deactivateRalphStateForCloseout, isCloseoutSatisfied, isDeslopStatus, readCloseout, writeCloseout } from '../../hooks/ralph/closeout.js';
import { executePlanActions, loadMapRecords, parseMapRef, planFromMap, renderActionOutcomes, renderMapPlan } from '../../factory/map-ingest.js';
import { composeMapPrd, criteriaItems, finalizeMapRun, launchGate, mapRunTaskPrompt, readMapRunSidecar } from '../../factory/map-run.js';
import { AFK_INCLUDE_USER_SETTINGS_ENV, defaultSpawnFn, factoryLinkArgv } from '../../hooks/session-end/spawn-next.js';
import { ralphLoopCommand, type LoopGate } from './ralph-loop.js';
import { MAX_VERIFY_COMMANDS, MAX_VERIFY_COMMAND_LENGTH, VERIFY_COMMAND_PATTERN } from '../../hooks/session-end/routing.js';
import { getOmcConfigDir } from '../../utils/config-dir.js';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { terminalText } from '../../lib/terminal-text.js';
import { quoteForCmd } from '../tmux-utils.js';

/** Read-only git commands ralph's stale-PRD detection and gitGrep checks need. */
const RALPH_AFK_READONLY_GIT = ['git status', 'git log', 'git diff', 'git rev-parse', 'git show', 'git merge-base'];

/**
 * The session's own feedback gate must be runnable inside the session: the
 * loop's continuation context (getRalphContext), the startup notice, and the
 * skill's NON-NEGOTIABLE precondition block all call `omc ralph verify` and
 * nothing else. Prefix-matched so `--write-baseline` / `--session <id>` /
 * `--json` all pass.
 *
 * Deliberately no OMC MCP entries: a live probe of an isolated session
 * (`--setting-sources project,local`) showed the bridge MCP server does not
 * register there at all — trace_summary / state_write / state_read simply do
 * not exist, so allowlist entries for them would be cargo-cult. Consequence,
 * documented in the skill's budget rule: the token-budget stop is
 * attended-only; headless cost control is task sizing.
 */
export const RALPH_AFK_SESSION_COMMANDS = ['Bash(omc ralph verify:*)'];

/**
 * Env var carrying the launcher's declared --verify list (JSON array) into the
 * headless session. When present, `omc ralph verify` runs exactly these
 * commands and ignores the PRD's feedbackCommands and package.json detection:
 * the session can edit both with its file tools, so trusting them would turn
 * the always-granted `omc ralph verify` entry into an arbitrary-shell escape
 * from the allowlist.
 */
export const RALPH_AFK_FEEDBACK_ENV = 'OMC_RALPH_AFK_FEEDBACK';

/** The declared --verify commands that pass the same boundary check as the allowlist. */
export function afkFeedbackCommands(verifyCommands: readonly string[]): string[] {
  return verifyCommands
    .filter((command) => command.length <= MAX_VERIFY_COMMAND_LENGTH && VERIFY_COMMAND_PATTERN.test(command))
    .slice(0, MAX_VERIFY_COMMANDS);
}

/** Args (command excluded) for one headless AFK ralph launch. */
export function ralphAfkArgv(task: string, verifyCommands: readonly string[] = [], sessionId: string = randomUUID()): string[] {
  // ralph's read-only git set rides the fixed-entry slot so it never eats
  // into the MAX_VERIFY_COMMANDS budget of the declared --verify list.
  const prompt = `/ralph --no-deslop ${task}`;
  const argv = factoryLinkArgv(prompt, sessionId, verifyCommands, RALPH_AFK_READONLY_GIT);
  const toolsIdx = argv.indexOf('--allowedTools');
  if (toolsIdx !== -1) {
    argv[toolsIdx + 1] = `${argv[toolsIdx + 1]},${RALPH_AFK_SESSION_COMMANDS.join(',')}`;
  }
  return argv;
}

export type SkillMaterialization = { status: 'created'; path: string } | { status: 'present' | 'diverged'; path: string };

/**
 * Materialize the bundled ralph skill into the project's skill scope so the
 * isolated session can load it. An existing project copy is never clobbered:
 * identical content is a no-op, diverged content is reported so a stale copy
 * from an older OMC install cannot silently persist across upgrades.
 */
export function materializeRalphSkill(directory: string): SkillMaterialization | null {
  const target = join(directory, '.claude', 'skills', 'ralph', 'SKILL.md');
  const source = join(getSkillsDir(), 'ralph', 'SKILL.md');
  if (!existsSync(source)) return null;
  const bundled = readFileSync(source, 'utf8');
  if (existsSync(target)) {
    const status = readFileSync(target, 'utf8') === bundled ? 'present' : 'diverged';
    return { status, path: target };
  }
  mkdirSync(join(directory, '.claude', 'skills', 'ralph'), { recursive: true });
  copyFileSync(source, target);
  return { status: 'created', path: target };
}

export function prepareRalphSkill(directory: string): SkillMaterialization | null {
  const materialized = materializeRalphSkill(directory);
  if (materialized?.status === 'diverged') {
    console.warn(`warning: ${materialized.path} differs from the bundled ralph skill — delete it to refresh, or keep it if the divergence is intentional`);
  }
  return materialized;
}

// The hard budget gate is a PreToolUse hook. A headless session loads hooks from user-level settings only
// when they are opted in, so a hard budget without that opt-in would not run: refuse to start instead.
export function hardBudgetRefusal(): string | null {
  if (process.env.OMC_BUDGET_ENFORCE !== 'hard' || process.env[AFK_INCLUDE_USER_SETTINGS_ENV] === '1') return null;
  return `OMC_BUDGET_ENFORCE=hard needs the budget hooks in the headless session, which load only with ${AFK_INCLUDE_USER_SETTINGS_ENV}=1 (user-level settings are then loaded).`;
}

export function ralphCommand(program: Command): Command {
  const cmd = program
    .command('ralph')
    .description('Ralph persistence loop launchers and feedback verification');
  cmd
    .command('afk')
    .description('Launch a headless ralph session with the factory AFK permission profile (scoped allowlist, project,local settings by default)')
    .argument('<task>', 'task description handed to the ralph loop')
    .option('--verify <command>', 'verification command the session may run (repeatable; validated like route-table verify entries)', (value: string, previous: string[]) => [...previous, value], [] as string[])
    .addHelpText('after', `
Examples:
  $ omc ralph afk "increase test coverage on the CLI helpers" --verify "npm test" --verify "npm run build"
  The spawned session runs /ralph (with --no-deslop: the mandatory deslop
  skill is plugin-bundled and invisible to the isolated session) under the
  factory AFK allowlist, read-only git, plus exactly the declared verify
  commands. The ralph skill is materialized as a project skill
  (.claude/skills/ralph) first — add it to .gitignore if the repo does not
  already ignore .claude/.`)
    .action((task: string, options: { verify: string[] }) => {
      const refusal = hardBudgetRefusal();
      if (refusal !== null) {
        console.error(`ralph afk refused: ${refusal}`);
        process.exitCode = 1;
        return;
      }
      if ((options.verify ?? []).length > MAX_VERIFY_COMMANDS) {
        console.error(`ralph afk refused: at most ${MAX_VERIFY_COMMANDS} --verify commands are allowed (got ${options.verify.length})`);
        process.exitCode = 1;
        return;
      }
      const rejectedVerify = (options.verify ?? []).filter((command) => afkFeedbackCommands([command]).length === 0);
      if (rejectedVerify.length > 0) {
        console.error(`ralph afk refused: --verify command(s) not accepted by the gate (start with a letter, use only letters, digits, spaces and _.:/=%@-, at most ${MAX_VERIFY_COMMAND_LENGTH} characters): ${rejectedVerify.map(commandText).join('; ')}`);
        process.exitCode = 1;
        return;
      }
      let materialized: SkillMaterialization | null;
      try {
        materialized = prepareRalphSkill(process.cwd());
      } catch (error) {
        console.error(`ralph afk refused: could not materialize the ralph skill (${error instanceof Error ? error.message : String(error)})`);
        process.exitCode = 1;
        return;
      }
      const sessionId = randomUUID();
      // The headless session cannot see its own uuid, so executors invented
      // session names for the gate command (live smoke). Hand it over: the
      // Bash tool inherits this env, and `omc ralph verify` falls back to it.
      process.env.OMC_SESSION_ID = sessionId;
      process.env[RALPH_AFK_FEEDBACK_ENV] = JSON.stringify(afkFeedbackCommands(options.verify ?? []));
      const argv = ralphAfkArgv(task, options.verify ?? [], sessionId);
      const child = defaultSpawnFn('claude', argv, { cwd: process.cwd() }) as { pid?: number; on?: (event: string, listener: (error: Error) => void) => void };
      if (typeof child.on === 'function') {
        child.on('error', (error) => {
          console.error(`ralph afk spawn failed: ${error.message}`);
          process.exitCode = 1;
        });
      }
      if (child.pid === undefined) {
        console.error('ralph afk spawn failed: no child process was created');
        process.exitCode = 1;
        return;
      }
      console.log(`ralph afk launched (session ${sessionId})`);
      console.log(`cwd ${process.cwd()}; verify: ${(options.verify ?? []).length > 0 ? options.verify.map(commandText).join(', ') : '(none declared)'}`);
      if (materialized?.status === 'created') console.log(`ralph skill materialized: ${materialized.path} (consider gitignoring .claude/)`);
    });

  // Iterated ralph (worker, then read-only reviewer, SHIP gated by verify). Off unless opted in.
  if (process.env.OMC_RALPH_LOOP === '1') {
    ralphLoopCommand(cmd, {
      workerArgv: (task, sessionId) => ralphAfkArgv(task, [], sessionId),
      prepareSkill: prepareRalphSkill,
      hardBudgetRefusal,
      gateCommands: (directory, approve) => loopGateCommands(directory, { approve }),
      // loopGateCommands rejects an invalid timeout before the first session, so the fallback is never taken.
      verify: (sessionId, directory, commands) => ralphVerify({ session: sessionId, trustedCommands: commands, timeoutMs: resolveFeedbackTimeoutMs() ?? undefined }, directory),
      feedbackEnv: RALPH_AFK_FEEDBACK_ENV,
    });
  }

  cmd
    .command('verify')
    .description('Judge the feedback state by diffing current failures against the session baseline (exit 0 clean, exit 1 new failures)')
    .option('--json', 'Output the judgment as JSON')
    .option('--session <id>', 'Session whose baseline to read (defaults to OMC_SESSION_ID, then a sole baseline under the state root)')
    .option('--write-baseline', 'Record the current failures as the session baseline instead of judging')
    .option('--timeout <seconds>', 'Per-command timeout in seconds (default 600; env OMC_RALPH_VERIFY_TIMEOUT_SECONDS)')
    .option('--fresh', 'Run every feedback command even when a remembered result matches the HEAD and tree (env OMC_RALPH_VERIFY_REUSE=1)')
    .option('--approve [code]', 'Approve the repository-supplied feedbackCommands in the PRD for this directory using the approval code printed with them (re-approval is required when the list changes)')
    .addHelpText('after', `
Examples:
  $ omc ralph verify --write-baseline     Record the baseline (Step 1f, first iteration)
  $ omc ralph verify                      Gate: exit 1 only when NEW failures appeared
  $ omc ralph verify --json               Machine-readable judgment
  $ omc ralph verify --fresh              Run every command even when OMC_RALPH_VERIFY_REUSE=1 could reuse a result
  $ omc ralph verify --session <id>       Judge another session's baseline
  $ omc ralph verify --timeout 1800       Allow 30 minutes per feedback command
  Feedback commands come from the PRD's feedbackCommands, falling back to
  package.json build/lint/test scripts. Inside an \`omc ralph afk\` session only
  the launcher's declared --verify commands run. Repository-supplied PRD
  feedbackCommands are printed with their source before anything runs and need
  approval with --approve <code>; the refusal prints the exact approval
  command, including --session <id> when the call had a session, and the
  --write-baseline, --timeout, --fresh and --json of the refused call. Run it as printed: without --write-baseline no baseline is
  recorded. The approval code is a digest of the exact ordered command list and
  the resolved directory, so a changed list asks again and a wrong or outdated
  code is refused. OMC_SECURITY=strict refuses unapproved PRD commands.
  A missing baseline is not a failure:
  verify reports the current signatures as a baseline candidate and exits 0.
  A command that exceeds the timeout is reported as timed out, not as a new
  failure: its partial output is discarded. Concurrent runs for one session are
  serialized; the second run exits 1 with a lock message.`)
    .action((options: { json?: boolean; session?: string; writeBaseline?: boolean; timeout?: string; fresh?: boolean; approve?: boolean | string }) => {
      const timeoutMs = resolveFeedbackTimeoutMs(options.timeout);
      if (timeoutMs === null) {
        console.error('omc ralph verify: --timeout must be a positive number of seconds');
        process.exitCode = 1;
        return;
      }
      process.exitCode = ralphVerify({ ...options, timeoutMs });
    });

  cmd
    .command('from-map')
    .description('Plan a ralph run from a wayfinder map’s frontier (tracker-only; writes nothing in this mode)')
    .option('--map <repo#number>', 'Map issue reference, e.g. owner/repo#46 (repo defaults to the current repository)')
    .option('--repo <name>', 'Repository override when --map carries only a number')
    .option('--execute', 'Act on the plan: claim auto tickets (with provenance), route human gates, draft criteria for criteria-less tickets and stop for human acceptance')
    .option('--launch', 'With --execute: compose the PRD from claimed tickets and launch the loop (refuses while drafted criteria await acceptance)')
    .option('--finalize', 'Write back: close verified source tickets with evidence comments and append the map pointer (needs --session)')
    .option('--session <id>', 'Session id for --launch/--finalize (defaults to a fresh id for --launch)')
    .option('--approve [code]', 'With --execute --launch: approve the repository PRD feedbackCommands for this directory using the printed code')
    .option('--json', 'Output the plan as JSON')
    .addHelpText('after', `
Examples:
  $ omc ralph from-map --map owner/repo#46             Plan the map's frontier (writes nothing)
  $ omc ralph from-map --map 46 --repo owner/repo --execute --launch   Claim, then launch the loop
  $ omc ralph from-map --map owner/repo#46 --finalize --session <id>    Write back a finished run
  Human-gated tickets (grilling, prototype, bare task) are routed to the
  human and NEVER claimed; a criteria-less ticket stops the run until a
  human edits and accepts its drafted criteria.`)
    .action((options: { map?: string; repo?: string; execute?: boolean; launch?: boolean; finalize?: boolean; session?: string; json?: boolean; approve?: boolean | string }) => {
      if (!options.map) {
        console.error('omc ralph from-map: --map <repo#number> is required');
        process.exitCode = 1;
        return;
      }
      // A launch headless session needs the same budget opt-in as afk; refuse before the map is read or any ticket is claimed.
      if (options.execute && options.launch) {
        const refusal = hardBudgetRefusal();
        if (refusal !== null) {
          console.error(`omc ralph from-map --launch refused: ${refusal}`);
          process.exitCode = 1;
          return;
        }
      }
      const ref = parseMapRef(options.map, options.repo);
      if (!ref) {
        console.error(`omc ralph from-map: could not parse map reference "${options.map}"`);
        process.exitCode = 1;
        return;
      }
      const records = loadMapRecords(ref);
      const plan = planFromMap(ref, records);

      if (options.finalize) {
        const sessionId = options.session ?? process.env.OMC_SESSION_ID;
        if (!sessionId) {
          console.error('omc ralph from-map --finalize: --session <id> (or OMC_SESSION_ID) is required');
          process.exitCode = 1;
          return;
        }
        const prd = readPrd(process.cwd(), sessionId);
        if (!prd) {
          console.error(`omc ralph from-map --finalize: no PRD for session ${sessionId} under ${process.cwd()}`);
          process.exitCode = 1;
          return;
        }
        // The compose-time sidecar is the mapping's home: story notes are
        // mutable and any reviewer note replaces the source-ticket note.
        const sidecar = readMapRunSidecar(process.cwd(), sessionId);
        const stories = prd.userStories
          .map((story) => ({
            ticket: sidecar?.stories.find((entry) => entry.id === story.id)?.ticket
              ?? Number(/source-ticket: \S*#(\d+)/.exec(story.notes ?? '')?.[1] ?? 0),
            id: story.id,
            title: story.title,
            description: story.description,
            acceptanceCriteria: story.acceptanceCriteria,
          }))
          .filter((story) => story.ticket > 0);
        const outcomes = finalizeMapRun(ref, stories, prd);
        console.log(renderActionOutcomes(outcomes));
        return;
      }

      if (!options.execute) {
        if (options.json) console.log(JSON.stringify(plan, null, 2));
        else console.log(renderMapPlan(plan));
        return;
      }

      const sessionId = options.session ?? randomUUID();
      if (options.launch) {
        // claude rejects a non-UUID --session-id and dies silently (stdio is
        // ignored on the spawn path) — validate before claiming anything.
        try {
          validateSessionId(sessionId);
        } catch {
          console.error(`omc ralph from-map --launch: --session must be a UUID (got "${sessionId}")`);
          process.exitCode = 1;
          return;
        }
      }
      const directory = process.cwd();
      let feedbackCommands: string[] = [];
      if (options.launch) {
        // Refuse unapproved repository-PRD commands before claiming any ticket.
        // With --json, stdout carries one JSON document, also for a refusal.
        const refuseLaunch = (reason: string, details: Record<string, unknown> = {}): void => {
          const note = `launch refused — ${reason}`;
          console.log(options.json ? jsonForTerminal({ plan, outcomes: [], note, ...details }, 2) : note);
          process.exitCode = 1;
        };
        const resolution = resolveFeedbackCommands(directory, sessionId);
        if (resolution.prdError) {
          refuseLaunch(resolution.prdError);
          return;
        }
        const declaredFeedback = resolution.commands;
        const rejectedFeedback = declaredFeedback.filter((command) => afkFeedbackCommands([command]).length === 0);
        if (rejectedFeedback.length > 0) {
          refuseLaunch(`feedback command(s) not accepted by the gate: ${rejectedFeedback.map(commandText).join('; ')}`);
          return;
        }
        if (declaredFeedback.length > MAX_VERIFY_COMMANDS) {
          refuseLaunch(`at most ${MAX_VERIFY_COMMANDS} feedback commands are allowed (got ${declaredFeedback.length})`);
          return;
        }
        const approvalRefusal = displayAndCheckPrdFeedbackApproval(declaredFeedback, directory, resolution.source, {
          approve: options.approve,
          sessionId,
          label: 'ralph from-map',
          retryWith: (code) => `the same omc ralph from-map command again with --approve ${code}`,
          stream: options.json ? 'stderr' : 'stdout',
        });
        if (approvalRefusal !== null) {
          refuseLaunch(approvalRefusal, {
            approvalCode: feedbackApprovalCode(declaredFeedback, directory),
            refusedCommands: declaredFeedback.map(commandText),
            refusedCommandsRaw: declaredFeedback,
          });
          return;
        }
        feedbackCommands = afkFeedbackCommands(declaredFeedback);
      }
      const outcomes = executePlanActions(plan, {
        provenance: { sessionId, mode: 'hitl', at: new Date().toISOString() },
      });
      const ticketsWithoutCriteria: number[] = [];
      const report = (extra?: string): void => {
        const excluded = ticketsWithoutCriteria.length > 0
          ? `Excluded ${ticketsWithoutCriteria.map((ticket) => `#${ticket}`).join(', ')} from launch because current acceptance criteria are unavailable.`
          : '';
        const note = [extra, excluded].filter(Boolean).join('\n');
        if (options.json) console.log(JSON.stringify({ plan, outcomes, ...(note ? { note } : {}) }, null, 2));
        else {
          console.log(renderMapPlan(plan));
          console.log(renderActionOutcomes(outcomes));
          if (note) console.log(note);
        }
      };
      if (!options.launch) {
        report();
        return;
      }
      // The launch gate reads the POST-action truth: a human may have accepted
      // a drafted ticket's criteria in the meantime.
      const launchRecords = loadMapRecords(ref);
      const gate = launchGate(outcomes, launchRecords);
      if (!gate.ok) {
        report(`launch refused — human acceptance required:\n${gate.blocked.map((b) => `  #${b.ticket}: ${b.reason}`).join('\n')}`);
        process.exitCode = 1;
        return;
      }
      // Drafting follows a successful claim, so a ticket whose criteria were
      // accepted before the gate can also run.
      const claimed = new Set(outcomes
        .filter(({ action }) => action === 'claimed' || action === 'drafted-then-stopped')
        .map(({ ticket }) => ticket));
      const executablePlan: typeof plan = { ...plan, planned: [] };
      for (const ticket of plan.planned) {
        if (!claimed.has(ticket.number)) continue;
        const record = launchRecords.find((entry) => entry.number === ticket.number);
        if (criteriaItems(record?.body ?? '').length === 0) {
          ticketsWithoutCriteria.push(ticket.number);
          continue;
        }
        executablePlan.planned.push({ ...ticket, disposition: 'ingest-with-criteria' });
      }
      if (executablePlan.planned.length === 0) {
        report('launch refused — no successfully claimed tickets with acceptance criteria');
        process.exitCode = 1;
        return;
      }

      try {
        prepareRalphSkill(directory);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const assignedTickets = Array.from(claimed, (ticket) => `#${ticket}`).join(', ');
        report(`launch refused — could not materialize the ralph skill (${reason})\nClear the assignments for ${assignedTickets} before retrying.`);
        process.exitCode = 1;
        return;
      }
      const composed = composeMapPrd(directory, sessionId, executablePlan, launchRecords, { feedbackCommands });
      if (!composed.written) {
        report(`launch refused — PRD not composed: ${composed.error ?? 'unknown'}`);
        process.exitCode = 1;
        return;
      }
      process.env.OMC_SESSION_ID = sessionId;
      process.env[RALPH_AFK_FEEDBACK_ENV] = JSON.stringify(feedbackCommands);
      const argv = ralphAfkArgv(mapRunTaskPrompt(executablePlan, composed.stories), [], sessionId);
      const child = defaultSpawnFn('claude', argv, { cwd: directory }) as { pid?: number; on?: (event: string, listener: (error: Error) => void) => void };
      if (typeof child.on === 'function') {
        child.on('error', (error) => {
          console.error(`map run spawn failed: ${error.message}`);
          process.exitCode = 1;
        });
      }
      if (child.pid === undefined) {
        console.error('map run spawn failed: no child process was created — the PRD is composed; re-run with --launch after checking `claude` is on PATH');
        if (ticketsWithoutCriteria.length > 0) report();
        process.exitCode = 1;
        return;
      }
      report(`launched (session ${sessionId}); PRD at ${composed.prdPath}; finalize with --finalize --session ${sessionId}`);
    });

  cmd
    .command('closeout')
    .description('Record or verify the session\'s terminal closeout record (Step 7.5)')
    .option('--deslop <status>', 'Record the closeout: "completed" or "skipped"')
    .option('--check', 'Verify the closeout record matches the current criteria revision')
    .option('--json', 'Output as JSON')
    .option('--session <id>', 'Session id (defaults to OMC_SESSION_ID)')
    .addHelpText('after', '\nExamples:\n  $ omc ralph closeout --deslop completed   Record the closeout after Step 6 completes\n  $ omc ralph closeout --check              Verify the closeout gate for the next step\n  $ omc ralph closeout --check --json       Machine-readable judgment\n  The closeout is a terminal record tying session completion to the criteria\n  revision that was active at completion time. Its presence gates further\n  verification steps and is required for clean session closure.')
    .action((options: { deslop?: string; check?: boolean; json?: boolean; session?: string }) => {
      process.exitCode = ralphCloseout(options);
    });

  return cmd;
}

/**
 * Feedback commands for judgment. Inside an `omc ralph afk` session only the
 * launcher-declared list counts; otherwise the PRD's declared list, else
 * package-script detection. A found but unreadable PRD returns its error
 * instead of falling through to package-script detection.
 */
export interface FeedbackCommandSource {
  kind: 'prd' | 'package' | 'afk' | 'loop';
  /** The file the commands came from, when they came from a repository file. */
  path?: string;
}

export interface FeedbackCommandsResolution {
  commands: string[];
  source?: FeedbackCommandSource;
  prdError?: string;
}

export function resolveFeedbackCommands(directory: string, sessionId?: string): FeedbackCommandsResolution {
  const afk = process.env[RALPH_AFK_FEEDBACK_ENV];
  if (afk !== undefined) {
    try {
      const parsed: unknown = JSON.parse(afk);
      const commands = Array.isArray(parsed) ? afkFeedbackCommands(parsed.filter((c): c is string => typeof c === 'string')) : [];
      return commands.length > 0 ? { commands, source: { kind: 'afk' } } : { commands };
    } catch {
      return { commands: [] };
    }
  }
  const prdPath = findPrdPath(directory, sessionId);
  if (prdPath) {
    const { prd, error } = readPrdFromPath(prdPath);
    if (error) return { commands: [], prdError: error };
    if (prd?.feedbackCommands?.length) return { commands: [...prd.feedbackCommands], source: { kind: 'prd', path: prdPath } };
  }
  try {
    const packagePath = join(directory, 'package.json');
    const pkg = JSON.parse(readFileSync(packagePath, 'utf8')) as { scripts?: Record<string, string> };
    const scripts = pkg.scripts ?? {};
    // Script NAMES are not commands — `test` is not an executable; the
    // detected entries must be runnable invocations.
    const commands = ['build', 'typecheck', 'lint', 'test', 'test:run']
      .filter((name) => typeof scripts[name] === 'string')
      .map((name) => `npm run ${name}`);
    return commands.length > 0 ? { commands, source: { kind: 'package', path: packagePath } } : { commands };
  } catch {
    return { commands: [] };
  }
}

/** The package scripts whose passes are shared with `omc check`, which runs them as `npm run <script>`. */
const SHARED_PACKAGE_CHECKS = ['typecheck', 'lint', 'test', 'test:run'] as const;
type PackageCheckScript = (typeof SHARED_PACKAGE_CHECKS)[number];

/**
 * The package script that `command` runs when it is a shared package check (`npm run <script>` or `npm test`) and the script exists
 * in `directory`'s package.json. Null for any other command, `build` included: its outputs are never reused.
 */
function packageCheckOf(command: string, directory: string): PackageCheckScript | null {
  const script = command === 'npm test' ? 'test' : SHARED_PACKAGE_CHECKS.find((name) => command === `npm run ${name}`);
  if (script === undefined) return null;
  try {
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
    return typeof pkg.scripts?.[script] === 'string' ? script : null;
  } catch {
    return null;
  }
}

/** Whether the session's PRD has a story that is not complete yet. No session, no PRD or no story: nothing is open. */
function hasUnfinishedStories(directory: string, sessionId: string): boolean {
  const prdPath = sessionId ? findPrdPath(directory, sessionId) : null;
  if (!prdPath) return false;
  const { prd, error } = readPrdFromPath(prdPath);
  if (error || !prd || prd.userStories.length === 0) return false;
  return !getPrdStatus(prd).allComplete;
}

/**
 * The pass key of a shared package check run in `directory`, named by the repository at `root` (see change-check/pass-store.ts).
 * `argv` is the command as it runs: the full script, or the related run of it. `point` is the run point the key names; `startPoint` is
 * the run point the run started from, for a pass that the run wrote. Null when no key can be made, `root` included.
 */
function sharedPassKey(
  root: string | null,
  directory: string,
  argv: readonly string[],
  tree: string | null,
  earlier: readonly string[],
  point: RunPoint | null,
  startPoint: RunPoint | null = null,
): string | null {
  if (root === null) return null;
  return passKey({ root, treeId: tree, argv, cwd: directory, earlier, point, startPoint });
}

/** Whether the baseline's run of a command passed: exit 0 with no failure signature. Only a command that passed then runs its related tests. */
function baselinePassed(entry: CommandBaseline | undefined): boolean {
  return entry?.exitCode === 0 && entry.signatures.length === 0;
}

/**
 * Whether a related run settles its command. Only a run whose related tests passed does: a failure, a run that found no test, or a run
 * that could not run leaves the decision to the full command. A timeout settles it, because the time limit stays the limit of the related run.
 */
function relatedRunSettles(result: CommandBaseline, output: string): boolean {
  if (result.timedOut) return true;
  if (result.unrunnable || result.exitCode === undefined) return false;
  return judgeRelated(result.exitCode, output) === 'passed';
}

/** The related-tests command of a shared package check. A git error that makes it throw means no related form, so the full command runs. */
function relatedCommandOf(directory: string, script: string, head: string | undefined): string | null {
  try {
    return relatedTestCommand(directory, script, head);
  } catch {
    return null;
  }
}

/** The run point of `directory` in the repository at `root`. Null when there is no root, so no key can be made. */
function sharedRunPoint(root: string | null, directory: string): RunPoint | null {
  return root === null ? null : readRunPoint(root, directory);
}

/** The top of the git repository that holds `directory`. Null when git cannot say, which turns the shared passes off. */
function repositoryRoot(directory: string): string | null {
  try {
    const top = gitText(directory, ['rev-parse', '--show-toplevel']).trim();
    return top === '' ? null : top;
  } catch {
    return null;
  }
}

interface FeedbackApprovalRecord {
  directory: string;
  code: string;
  commands: string[];
  source?: string;
  approvedAt: string;
}

/** What `readFeedbackApproval` found: the record, or why the stored approval could not be read. */
interface FeedbackApprovalRead {
  record: FeedbackApprovalRecord | null;
  readFailure: string | null;
}

/**
 * A command as the user must see it before approving: every character that is invisible, reorders text, or is a space other
 * than U+0020 is shown as an escape. Stricter than `terminalText`, which other commands use for prose, where joiners belong to words and emoji.
 * Invisible characters are escaped before `terminalText` runs, so they take the braced form; bidirectional controls keep `terminalText`'s form.
 */
function commandText(value: string): string {
  return terminalText(value.replace(/(?!\p{Bidi_Control})[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|(?!\u0020)\p{Zs}/gu, (character) => (
    `\\u{${character.codePointAt(0)!.toString(16)}}`
  )));
}

/**
 * JSON text for a terminal: U+007F-U+009F and the format, line and paragraph separator characters are written as \uXXXX escapes,
 * one per UTF-16 code unit. `JSON.parse` reads back the same values, so a consumer of the JSON sees the command as it is.
 */
function jsonForTerminal(value: unknown, space?: number): string {
  return JSON.stringify(value, null, space).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
    let escaped = '';
    for (let index = 0; index < character.length; index += 1) escaped += `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`;
    return escaped;
  });
}

/**
 * Approval state lives in the user config dir, never in the repository it is meant to protect. The path is expanded to
 * absolute, so a refusal that names it says where the store really is.
 */
function feedbackApprovalPath(directory: string): string {
  const root = resolve(directory);
  const key = createHash('sha256').update(root).digest('hex');
  return join(resolve(getOmcConfigDir()), 'ralph-feedback-approvals', `${key}.json`);
}

/** Short approval code binding the exact ordered command list to the resolved directory. */
export function feedbackApprovalCode(commands: readonly string[], directory: string): string {
  return createHash('sha256')
    .update(JSON.stringify([resolve(directory), ...commands]))
    .digest('hex')
    .slice(0, 12);
}

function sameCommands(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((command, index) => command === right[index]);
}

/** Why a store access failed: the error code when it has one, otherwise its message, escaped for display. */
function storeErrorCause(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string') return code;
  return commandText(error instanceof Error ? error.message : String(error));
}

/** A missing approval file is no approval; any other read or parse failure is reported as a broken store. */
function readFeedbackApproval(directory: string): FeedbackApprovalRead {
  let parsed: Partial<FeedbackApprovalRecord> | null;
  try {
    parsed = JSON.parse(readFileSync(feedbackApprovalPath(directory), 'utf8')) as Partial<FeedbackApprovalRecord> | null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { record: null, readFailure: null };
    return { record: null, readFailure: storeErrorCause(error) };
  }
  if (parsed === null || parsed.directory !== resolve(directory) || typeof parsed.code !== 'string' || !Array.isArray(parsed.commands) || !parsed.commands.every((command) => typeof command === 'string')) {
    return { record: null, readFailure: null };
  }
  return {
    record: {
      directory: parsed.directory,
      code: parsed.code,
      commands: [...parsed.commands],
      ...(typeof parsed.source === 'string' ? { source: parsed.source } : {}),
      approvedAt: typeof parsed.approvedAt === 'string' ? parsed.approvedAt : '',
    },
    readFailure: null,
  };
}

/** Records the approval; returns why it could not be stored, or null on success. */
function writeFeedbackApproval(directory: string, code: string, commands: readonly string[], source: string, now: Date): string | null {
  try {
    atomicWriteJsonSync(feedbackApprovalPath(directory), {
      directory: resolve(directory),
      code,
      commands: [...commands],
      source,
      approvedAt: now.toISOString(),
    });
    return null;
  } catch (error) {
    return storeErrorCause(error);
  }
}

function describeFeedbackSource(source: FeedbackCommandSource | undefined): string {
  if (!source) return 'unknown source';
  if (source.kind === 'prd') return source.path ?? 'prd.json';
  if (source.kind === 'package') return source.path ?? 'package.json';
  if (source.kind === 'afk') return `launcher --verify list (${RALPH_AFK_FEEDBACK_ENV})`;
  return 'ralph loop gate commands (pinned before the first worker session)';
}

/**
 * Quotes a value for the shell that will run the printed command: quoteForCmd on Windows (cmd.exe and PowerShell), single quotes
 * elsewhere. A plain word is printed as it is.
 */
function shellQuote(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) return value;
  if (process.platform === 'win32') return quoteForCmd(value);
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The options of a refused `ralph verify` call that its approval command must keep, so that it does what that call would have done. */
interface KeptVerifyOptions { writeBaseline?: boolean; timeout?: string; fresh?: boolean; json?: boolean }

function approvalCommand(approvalCode: string, sessionId?: string, kept: KeptVerifyOptions = {}): string {
  return [
    `omc ralph verify --approve ${approvalCode}`,
    ...(sessionId ? [`--session ${shellQuote(sessionId)}`] : []),
    ...(kept.writeBaseline ? ['--write-baseline'] : []),
    ...(kept.timeout?.trim() ? [`--timeout ${Number(kept.timeout)}`] : []),
    ...(kept.fresh ? ['--fresh'] : []),
    ...(kept.json ? ['--json'] : []),
  ].join(' ');
}

/**
 * The approval check shared by `omc ralph verify`, `omc ralph loop` and
 * `omc ralph from-map --launch`. `approve` records the exact command list for
 * the resolved directory when its code matches; every refusal names the exact
 * command to run, including the resolved `--session` when the call had a session.
 */
function checkPrdFeedbackApproval(
  commands: readonly string[],
  directory: string,
  source: FeedbackCommandSource | undefined,
  approve: boolean | string | undefined,
  now: Date,
  sessionId?: string,
  retryWith: (approvalCode: string, sessionId?: string) => string = approvalCommand,
): { ok: true } | { ok: false; message: string } {
  const approvalCode = feedbackApprovalCode(commands, directory);
  const stored = readFeedbackApproval(directory);
  const approval = stored.record;
  const approved = approval !== null && approval.code === approvalCode && sameCommands(approval.commands, commands);
  const retry = retryWith(approvalCode, sessionId);
  const approveProvided = approve !== undefined && approve !== false;
  if (approveProvided) {
    const supplied = typeof approve === 'string' ? approve.trim() : '';
    if (supplied === '') {
      return { ok: false, message: `--approve requires the approval code printed with the current repository-supplied feedback commands (approval code: ${approvalCode}); run ${retry}` };
    }
    if (supplied !== approvalCode) {
      return { ok: false, message: `the approval code does not match the current repository-supplied feedback commands (approval code: ${approvalCode}); review the commands and their source (${commandText(describeFeedbackSource(source))}) and run ${retry}` };
    }
    const writeFailure = writeFeedbackApproval(directory, approvalCode, commands, describeFeedbackSource(source), now);
    if (writeFailure !== null) {
      return { ok: false, message: `could not record approval for the repository-supplied feedback commands (${feedbackApprovalPath(directory)}: ${writeFailure}); after fixing the store, run ${retry}` };
    }
    return { ok: true };
  }
  if (approved) return { ok: true };
  const changed = approval !== null && (!sameCommands(approval.commands, commands) || approval.code !== approvalCode);
  const reason = stored.readFailure !== null
    ? `the stored approval could not be read (${feedbackApprovalPath(directory)}: ${stored.readFailure}), so the repository-supplied feedback commands are not approved`
    : changed
      ? 'the repository-supplied feedback commands changed since they were approved'
      : 'the repository-supplied feedback commands are not approved';
  const strictNote = process.env.OMC_SECURITY === 'strict'
    ? '; OMC_SECURITY=strict refuses unapproved repository-supplied commands'
    : '';
  return { ok: false, message: `${reason}${strictNote}; review the commands and their source (${commandText(describeFeedbackSource(source))}), then run ${retry}` };
}

/**
 * Displays repository-PRD feedback commands with their source and approval
 * code, then checks the shared approval record. Returns the refusal message,
 * or null when the commands are approved (or their source is not the PRD).
 */
function displayAndCheckPrdFeedbackApproval(
  commands: readonly string[],
  directory: string,
  source: FeedbackCommandSource | undefined,
  options: { approve?: boolean | string; sessionId?: string; now?: Date; label?: string; stream?: 'stdout' | 'stderr'; retryWith?: (approvalCode: string) => string } = {},
): string | null {
  if (source?.kind !== 'prd' || commands.length === 0) return null;
  const approvalCode = feedbackApprovalCode(commands, directory);
  printFeedbackPlan(commands, source, options.stream ?? 'stderr', approvalCode, options.label);
  const outcome = checkPrdFeedbackApproval(commands, directory, source, options.approve, options.now ?? new Date(), options.sessionId, options.retryWith);
  return outcome.ok ? null : outcome.message;
}

function printFeedbackPlan(commands: readonly string[], source: FeedbackCommandSource | undefined, stream: 'stdout' | 'stderr', approvalCode?: string, label = 'ralph verify'): void {
  if (commands.length === 0) return;
  const write = stream === 'stderr' ? (line: string) => console.error(line) : (line: string) => console.log(line);
  write(`${label}: ${commands.length} feedback command(s) from ${commandText(describeFeedbackSource(source))}:`);
  for (const command of commands) write(`  ${commandText(command)}`);
  if (approvalCode) write(`  approval code: ${approvalCode}`);
}

const SHELL_MISSING_COMMAND_PATTERN = /^(?:[^:\r\n]*\/)?(?:sh|bash):\s*(?:(?:line\s+)?\d+:\s*)?[^:\r\n]+:\s*(?:command not found|not found)\s*$|^(?:zsh:\s*)?(?:(?:line\s+)?\d+:\s*)?command not found:\s*\S+\s*$|^['"][^'"\r\n]+['"] is not recognized as an internal or external command\b/im;

/** Default wall-clock budget for one feedback command (10 minutes). */
export const DEFAULT_FEEDBACK_TIMEOUT_MS = 600_000;

/**
 * Resolve the per-command budget: `--timeout <seconds>`, then
 * OMC_RALPH_VERIFY_TIMEOUT_SECONDS, then the 10-minute default.
 * Returns null for a value that is not a positive number of milliseconds:
 * `spawnSync` treats a 0 timeout as "no deadline", so a budget that rounds to
 * zero (for example `--timeout 0.0001`) must be rejected, not passed through.
 */
export function resolveFeedbackTimeoutMs(raw?: string): number | null {
  const value = raw ?? process.env.OMC_RALPH_VERIFY_TIMEOUT_SECONDS;
  if (value === undefined || value.trim() === '') return DEFAULT_FEEDBACK_TIMEOUT_MS;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const timeoutMs = Math.round(seconds * 1000);
  return timeoutMs >= 1 ? timeoutMs : null;
}

/**
 * Gate commands for `omc ralph loop`: the PRD's feedbackCommands as they stand
 * before the first worker session (the project PRD or the omc-state PRD), through
 * the AFK boundary check. The loop pins the command strings, not what they run:
 * a command such as `npm test` still runs the package.json script, which a worker
 * can rewrite. Package scripts are not read as a gate source.
 */
export function loopGateCommands(directory: string, options: { approve?: boolean | string; sessionId?: string; now?: Date } = {}): LoopGate {
  if (resolveFeedbackTimeoutMs() === null) {
    return { commands: [], prd: null, error: 'OMC_RALPH_VERIFY_TIMEOUT_SECONDS must be a positive number of seconds' };
  }
  const prdPath = findPrdPath(directory);
  if (!prdPath) return { commands: [], prd: null };
  const { prd, error } = readPrdFromPath(prdPath);
  if (error) return { commands: [], prd: null, error };
  const declared = prd?.feedbackCommands ?? [];
  const commands = afkFeedbackCommands(declared);
  if (commands.length !== declared.length) {
    // A command the gate would not run is an error, not a silent drop: the loop never passes with fewer checks than the PRD declares.
    const rejected = declared.filter((command) => afkFeedbackCommands([command]).length === 0);
    const reason = rejected.length > 0 ? rejected.map(commandText).join('; ') : `more than ${MAX_VERIFY_COMMANDS} commands`;
    return { commands: [], prd: prd ?? null, error: `the PRD's feedbackCommands are not all accepted by the loop gate (${reason})` };
  }
  const approvalRefusal = displayAndCheckPrdFeedbackApproval(commands, directory, { kind: 'prd', path: prdPath }, {
    approve: options.approve,
    sessionId: options.sessionId,
    now: options.now,
    label: 'ralph loop',
    stream: 'stderr',
    // Without a session, `ralph verify` can select the PRD of a recorded session instead of the one the loop reads.
    retryWith: (code) => `the same omc ralph loop command again with --approve ${code}`,
  });
  if (approvalRefusal !== null) {
    return { commands: [], prd: prd ?? null, error: approvalRefusal };
  }
  return { commands, prd: prd ?? null };
}

/**
 * Run one feedback command on the current tree and fingerprint its failures. `onOutput` receives the combined output of the run before
 * the result is judged, so a caller can tell what the run covered.
 */
export function runFeedbackCommand(
  command: string,
  directory: string,
  options: { timeoutMs?: number; onOutput?: (text: string) => void } = {},
): CommandBaseline {
  try {
    const result = spawnSync(command, {
      shell: true,
      cwd: directory,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? DEFAULT_FEEDBACK_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    options.onOutput?.(output);
    const errorCode = result.error && 'code' in result.error && typeof result.error.code === 'string'
      ? result.error.code
      : undefined;
    // spawnSync also reports errors after a child ran (for example, ETIMEDOUT); pid 0 means no child started.
    const failedToSpawn = Boolean(result.error) && result.pid === 0;
    if (errorCode === 'ETIMEDOUT') {
      // The process was killed mid-run. Its partial output is not failure
      // evidence, and its progress lines shift with elapsed time (issues
      // #4794/#4795), so record the timeout instead of fingerprinting it.
      return { signatures: [], timedOut: true };
    }
    // The exit code is the contract the skill gives a feedback command. A
    // command that exits 0 has no failures to fingerprint, so its success
    // output must not become a baseline signature. This matters when the
    // baseline is recorded against a check that is *designed* to fail before
    // the work starts: once the check passes, printing "all checks passed"
    // must not read as a NEW failure.
    if (result.status === 0 && !result.error) {
      return { signatures: [], exitCode: 0 };
    }
    const outputWithExecutionError = errorCode && errorCode !== 'ENOENT'
      ? `${output}\nCommand execution failed: ${errorCode}`
      : output;
    const signatures = signatureLines(outputWithExecutionError);
    const hasShellMissingCommand = SHELL_MISSING_COMMAND_PATTERN.test(output);
    const otherSignatures = hasShellMissingCommand
      ? signatureLines(output.split(/\r?\n/).filter((line) => (
        !SHELL_MISSING_COMMAND_PATTERN.test(line)
        && !/^>\s/.test(line)
        && !/^operable program or batch file\.?$/i.test(line)
      )).join('\n'))
      : signatures;
    const unrunnable = failedToSpawn
      || result.status === 126
      || result.status === 127
      || (!result.error && hasShellMissingCommand && otherSignatures.length === 0);
    const exitCode = !unrunnable && typeof result.status === 'number' ? result.status : undefined;
    return {
      signatures: unrunnable ? [] : signatures,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(unrunnable ? { unrunnable: true } : {}),
    };
  } catch (error) {
    const errorCode = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    return errorCode === 'ENOENT'
      ? { signatures: [], unrunnable: true }
      : { signatures: [`Command execution failed: ${errorCode ?? 'unknown'}`] };
  }
}

/**
 * Closeout state for the session's PRD.
 *
 * Ralph's terminal steps (the Step 7.5 deslop pass and the Step 8 closeout)
 * are prose in the skill; nothing failed when an agent skipped them. Once
 * every story is complete the gate therefore requires a record, bound to the
 * governing criteria revision so a later amendment invalidates it.
 */
export interface CloseoutGate {
  required: boolean;
  satisfied: boolean;
  criteriaRevision: string | null;
  deslop: string | null;
}

export function evaluateCloseoutGate(directory: string, stateRoot: string, sessionId: string): CloseoutGate {
  // The record is session-scoped. Without a session there is nowhere to write
  // or read it, so there is nothing to gate (verify still judges feedback).
  if (!sessionId) return { required: false, satisfied: true, criteriaRevision: null, deslop: null };
  const prdPath = findPrdPath(directory, sessionId || undefined);
  if (!prdPath) return { required: false, satisfied: true, criteriaRevision: null, deslop: null };
  const { prd } = readPrdFromPath(prdPath);
  // A PRD with no stories has finished nothing, so there is nothing to close
  // out (verify on a story-less PRD only judges feedback).
  if (!prd || prd.userStories.length === 0 || !getPrdStatus(prd).allComplete) {
    return { required: false, satisfied: true, criteriaRevision: null, deslop: null };
  }
  const criteriaRevision = getPrdGoverningCriteriaRevision(prd);
  const record = sessionId ? readCloseout(closeoutPath(stateRoot, sessionId)) : null;
  return {
    required: true,
    satisfied: isCloseoutSatisfied(record, criteriaRevision),
    criteriaRevision,
    deslop: record?.deslop ?? null,
  };
}

/** The closeout action: write a revision-bound record, or check the existing one. */
export function ralphCloseout(
  options: { deslop?: string; check?: boolean; json?: boolean; session?: string },
  directory: string = process.cwd(),
  now: Date = new Date(),
): number {
  const stateRoot = getOmcRoot(directory);
  const sessionId = options.session ?? process.env.OMC_SESSION_ID ?? '';
  if (!sessionId) {
    console.error('omc ralph closeout: no session id — pass --session <id> (or set OMC_SESSION_ID)');
    return 1;
  }
  try {
    validateSessionId(sessionId);
  } catch (error) {
    console.error(`omc ralph closeout: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const prdPath = findPrdPath(directory, sessionId);
  if (!prdPath) {
    console.error('omc ralph closeout: no PRD for this session — a closeout records a completed ralph run');
    return 1;
  }
  const { prd, error } = readPrdFromPath(prdPath);
  if (!prd) {
    console.error(`omc ralph closeout: ${error ?? 'invalid PRD'}`);
    return 1;
  }
  const criteriaRevision = getPrdGoverningCriteriaRevision(prd);
  const path = closeoutPath(stateRoot, sessionId);

  if (options.check) {
    const record = readCloseout(path);
    const satisfied = isCloseoutSatisfied(record, criteriaRevision);
    if (options.json) {
      console.log(JSON.stringify({ sessionId, satisfied, criteriaRevision, closeout: record }));
    } else if (satisfied) {
      console.log(`ralph closeout: recorded (deslop: ${record?.deslop})`);
    } else {
      console.log('ralph closeout: no record matches the current criteria revision — run `omc ralph closeout --deslop completed|skipped`');
    }
    return satisfied ? 0 : 1;
  }

  if (!getPrdStatus(prd).allComplete) {
    console.error('omc ralph closeout: the PRD still has incomplete stories — record the closeout only after Step 6 completes');
    return 1;
  }
  if (!isDeslopStatus(options.deslop)) {
    console.error('omc ralph closeout: pass --deslop completed or --deslop skipped (Step 7.5)');
    return 1;
  }
  const written = writeCloseout(path, { sessionId, deslop: options.deslop, criteriaRevision }, now);
  if (options.json) {
    console.log(JSON.stringify({ sessionId, written, path, criteriaRevision, deslop: options.deslop }));
  } else if (written) {
    console.log(`ralph closeout: recorded (deslop: ${options.deslop}) at ${path}`);
  } else {
    console.error(`omc ralph closeout: could not write ${path}`);
  }
  return written ? 0 : 1;
}

/** Whether a directory name is a valid session id; a session directory with another name cannot hold a session. */
function isSessionId(name: string): boolean {
  try {
    validateSessionId(name);
    return true;
  } catch {
    return false;
  }
}

/** The verify action, extracted so tests can drive it directly. Exit code is the contract. */
export function ralphVerify(options: { json?: boolean; session?: string; writeBaseline?: boolean; timeout?: string; timeoutMs?: number; fresh?: boolean; approve?: boolean | string; trustedCommands?: string[] }, directory: string = process.cwd(), now: Date = new Date()): number {
  const stateRoot = getOmcRoot(directory);
  let sessionId = options.session ?? process.env.OMC_SESSION_ID ?? '';
  if (sessionId) {
    try {
      validateSessionId(sessionId);
    } catch (error) {
      console.error(`omc ralph verify: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  if (!sessionId) {
    // A run whose baseline was written without a session id is still findable
    // when exactly one exists; ambiguity is an error, not a guess.
    try {
      const sessionsRoot = join(stateRoot, 'state', 'sessions');
      const candidates = readdirSync(sessionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && isSessionId(entry.name) && existsSync(baselinePath(stateRoot, entry.name)))
        .map((entry) => entry.name);
      if (candidates.length === 1) sessionId = candidates[0];
      else if (candidates.length > 1) {
        console.error(`omc ralph verify: ${candidates.length} baselines found under ${sessionsRoot} — pass --session <id>`);
        return 1;
      }
    } catch {
      // no baselines yet
    }
  }
  const path = sessionId ? baselinePath(stateRoot, sessionId) : '';
  const readCurrentBaseline = () => (path ? readBaseline(path) : null);
  const baseline = readCurrentBaseline();
  // The loop's SHIP gate passes its commands in: it must not read the session PRD, which the worker can rewrite.
  const resolution: FeedbackCommandsResolution = options.trustedCommands
    ? { commands: options.trustedCommands, source: { kind: 'loop' } }
    : resolveFeedbackCommands(directory, sessionId || undefined);
  if (resolution.prdError) {
    console.error(`omc ralph verify: ${resolution.prdError}`);
    if (options.json) {
      console.log(JSON.stringify({ sessionId: sessionId || null, baselinePresent: Boolean(baseline), commands: [], newFailures: [], resolvedFailures: [], unrunnableCommands: [], error: resolution.prdError }));
    }
    return 1;
  }
  const commands = resolution.commands;
  const requiresApproval = resolution.source?.kind === 'prd' && commands.length > 0;
  const approvalCode = requiresApproval ? feedbackApprovalCode(commands, directory) : undefined;
  printFeedbackPlan(commands, resolution.source, options.json ? 'stderr' : 'stdout', approvalCode);
  if (requiresApproval && approvalCode) {
    const safeCommands = commands.map(commandText);
    const refuse = (message: string): number => {
      console.error(`omc ralph verify refused: ${message}`);
      if (options.json) {
        console.log(jsonForTerminal({ sessionId: sessionId || null, baselinePresent: Boolean(baseline), commands: [], refusedCommands: safeCommands, refusedCommandsRaw: commands, approvalCode, newFailures: [], resolvedFailures: [], unrunnableCommands: [], error: message }));
      }
      return 1;
    };
    const outcome = checkPrdFeedbackApproval(commands, directory, resolution.source, options.approve, now, sessionId || undefined,
      (code, session) => approvalCommand(code, session, options));
    if (!outcome.ok) return refuse(outcome.message);
  }

  // The loop's SHIP gate (trustedCommands) judges exit codes only. A worker can rewrite the baseline and the closeout record, and the
  // loop's reviewer closes the iteration, so neither applies; a gate run is never reused from memory.
  const strictGate = options.trustedCommands !== undefined;
  const runGate = (): number => {
    // Re-read under the lock: a concurrent run may have re-recorded it.
    const gateBaseline = strictGate ? null : readCurrentBaseline();
    const closeout: ReturnType<typeof evaluateCloseoutGate> = strictGate
      ? { required: false, satisfied: true, criteriaRevision: null, deslop: null }
      : evaluateCloseoutGate(directory, stateRoot, sessionId || '');
    // A full run is owed for --fresh, for the baseline write, and while the closeout gate applies.
    const reuse = !strictGate && process.env.OMC_RALPH_VERIFY_REUSE === '1' && Boolean(path) && !options.writeBaseline && !options.fresh && !closeout.required;
    const cachePath = path ? verifyCachePath(path) : '';
    const remembered: VerifyCache = reuse ? readVerifyCache(cachePath) : {};
    // The cache file is shared by the packages of one repository, so an entry names the directory its command ran in.
    const rememberedKey = (command: string): string => `${directory}\n${command}`;
    const reusedCommands: string[] = [];
    const sharedCommands: string[] = [];
    const current: Record<string, CommandBaseline> = {};
    // The repository root is read once. The own cache binds to the whole tree of that repository, so an uncommitted change in a sibling
    // package makes an entry miss. Outside git the binding is empty, so nothing is reused, as before.
    const repoRoot = !strictGate && process.env.OMC_RALPH_VERIFY_REUSE === '1' ? repositoryRoot(directory) : null;
    const treeRoot = repoRoot ?? directory;
    // Shared passes of the package checks are read and written only with the same switch, and never by the loop's gate.
    // The root names the shared passes, with the directory; a package never takes another package's pass.
    const sharedRoot = reuseEnabled() ? repoRoot : null;
    const shareMemory = sharedRoot !== null;
    // A read needs an open story: a complete PRD, --fresh and --write-baseline run every command. Their passes are still written.
    const sharedReuse = shareMemory && !options.writeBaseline && !options.fresh && hasUnfinishedStories(directory, sessionId);
    // Related tests stand in for a full package check only while stories remain, and only with the shared memory they sit beside.
    const relatedMode = sharedReuse && process.env.OMC_RALPH_VERIFY_RELATED === '1';
    // The commands that ran only their related tests, in order. The head the baseline records is read before the first command runs.
    const relatedCommands: string[] = [];
    const baselineHead = options.writeBaseline ? currentTreeBinding(directory, TREE_BINDING_BUDGET_MS).head : null;
    // Non-package commands that exited 0 earlier in this run, in order: a build may change ignored files that a check reads.
    const earlier: string[] = [];
    // Once a command that is not a package check fails, or its result comes from the own cache, the rest of the run writes no shared pass. A failed package check still forgets the passes it would have reused.
    let sharedOpen = shareMemory;
    for (const command of commands) {
      const script = packageCheckOf(command, directory);
      const before = reuse ? currentTreeBinding(treeRoot, TREE_BINDING_BUDGET_MS) : null;
      const cached = before ? cachedResultFor(remembered, rememberedKey(command), before) : null;
      if (cached) {
        current[command] = cached;
        reusedCommands.push(command);
        if (script === null) sharedOpen = false;
        continue;
      }
      const tree = script !== null && sharedOpen ? treeId(directory) : null;
      const startPoint = tree === null ? null : sharedRunPoint(sharedRoot, directory);
      // The related run replaces the full command only for a shared package check that the baseline passed.
      const related = relatedMode && script !== null && baselinePassed(gateBaseline?.commands[command])
        ? relatedCommandOf(directory, script, gateBaseline?.head)
        : null;
      const relatedArgv = related === null ? null : related.split(' ');
      const fullArgv = script === null ? null : ['npm', 'run', script];
      // The full command's pass is read first, then the related one's, as omc check reads them.
      const reusedArgv = sharedReuse && tree !== null
        ? [fullArgv, relatedArgv].find((argv): argv is string[] => argv !== null && readPass(sharedPassKey(sharedRoot, directory, argv, tree, earlier, startPoint)) !== null)
        : undefined;
      if (reusedArgv !== undefined) {
        current[command] = { signatures: [], exitCode: 0 };
        reusedCommands.push(command);
        sharedCommands.push(command);
        // A reused pass of the related tests is reported as related, as the run that wrote it was.
        if (reusedArgv === relatedArgv) relatedCommands.push(command);
        continue;
      }
      const startedAt = Date.now();
      let output = '';
      let result = runFeedbackCommand(related ?? command, directory, { timeoutMs: options.timeoutMs, onOutput: (text) => { output = text; } });
      const settled = related !== null && relatedRunSettles(result, output);
      if (related !== null && !settled) result = runFeedbackCommand(command, directory, { timeoutMs: options.timeoutMs });
      const durationMs = Date.now() - startedAt;
      // What ran, for the pass memory: the related command when it settled the command, else the full script.
      const ranArgv = settled ? relatedArgv : fullArgv;
      if (settled) relatedCommands.push(command);
      current[command] = result;
      // Remember only a full run whose tree is unchanged by the run itself: a command that edits the tree describes neither state.
      if (before && !settled && isRememberable(result)) {
        const after = currentTreeBinding(treeRoot, TREE_BINDING_BUDGET_MS);
        if (after.head !== null && after.dirtyHash !== null && after.head === before.head && after.dirtyHash === before.dirtyHash) {
          remembered[rememberedKey(command)] = { head: after.head, dirtyHash: after.dirtyHash, result, ts: now.toISOString() };
        }
      }
      if (script === null) {
        if (result.exitCode === 0) earlier.push(command);
        else sharedOpen = false;
      } else if (shareMemory && ranArgv !== null) {
        if (result.exitCode === 0) {
          // The pass is written only when the run left the tree and the state it reads as they were.
          const endPoint = tree !== null && treeId(directory) === tree ? sharedRunPoint(sharedRoot, directory) : null;
          if (startPoint !== null && endPoint !== null && endPoint.state === startPoint.state) {
            writePass(sharedPassKey(sharedRoot, directory, ranArgv, tree, earlier, endPoint, startPoint), durationMs);
          }
        } else {
          // A failed run removes the passes of the state it started from and of the state it left, both with the earlier commands
          // and without them: omc check reads the pass of a run that had none.
          const endTree = treeId(directory);
          const endPoint = endTree === null ? null : sharedRunPoint(sharedRoot, directory);
          for (const names of [earlier, []]) {
            for (const key of [
              sharedPassKey(sharedRoot, directory, ranArgv, tree, names, startPoint),
              sharedPassKey(sharedRoot, directory, ranArgv, endTree, names, endPoint),
              sharedPassKey(sharedRoot, directory, ranArgv, endTree, names, endPoint, startPoint),
            ]) {
              forgetPass(key);
            }
          }
        }
      }
    }
    if (reuse) writeVerifyCache(cachePath, remembered);
    const unrunnableCommands = Object.entries(current).filter(([, entry]) => entry.unrunnable).map(([command]) => command);
    const timedOutCommands = Object.entries(current).filter(([, entry]) => entry.timedOut).map(([command]) => command);
    // The line the discipline hook reads as a passed gate: every command exited 0 with no failure signature.
    const printAllExitedZero = () => {
      if (commands.length > 0 && commands.every((command) => current[command].exitCode === 0 && current[command].signatures.length === 0)) {
        console.log(`ralph verify: all ${commands.length} gate command(s) exited 0`);
      }
    };
    if (strictGate) {
      if (commands.length === 0) {
        console.log('ralph verify: no gate commands were given; nothing ran');
        return 1;
      }
      // Every gate command must exit 0 with no execution error. A command that could not run or timed out has no exit code, so it fails too.
      const failing = commands.filter((command) => current[command].exitCode !== 0 || current[command].signatures.length > 0);
      if (failing.length === 0) {
        console.log(`ralph verify: all ${commands.length} gate command(s) exited 0`);
        return 0;
      }
      console.log(`ralph verify: ${failing.length} gate command(s) did not exit 0`);
      for (const command of failing) {
        const entry = current[command];
        const state = entry.timedOut ? 'timed out' : entry.unrunnable ? 'could not run' : entry.exitCode !== undefined ? `exit ${entry.exitCode}` : 'no exit code';
        console.log(`  failed (${state}): ${commandText(command)}`);
        for (const signature of entry.signatures) console.log(`    ${signature}`);
      }
      return 1;
    }
    if (options.writeBaseline) {
      const result = path ? recordBaseline(path, current, now, baselineHead ?? undefined) : { written: false, added: 0, removed: 0 };
      const { written, previousPath } = result;
      const transitionNote = result.becameUnrunnable?.length
        ? `, ${result.becameUnrunnable.length} command${result.becameUnrunnable.length === 1 ? '' : 's'} became unrunnable (${result.becameUnrunnable.map(commandText).join(', ')})`
        : '';
      const note = written
        ? previousPath
          ? `baseline replaced: +${result.added} signature${result.added === 1 ? '' : 's'}, -${result.removed} signature${result.removed === 1 ? '' : 's'}${transitionNote} (previous saved at ${previousPath})`
          : `baseline recorded at ${path}`
        : path
          ? 'could not write a baseline'
          : 'could not write a baseline (no session id; pass --session)';
      if (options.json) console.log(JSON.stringify({ sessionId: sessionId || null, baselineWritten: written, previousPath: previousPath ?? null, added: result.added, removed: result.removed, becameUnrunnable: (result.becameUnrunnable ?? []).map(commandText), commands: commands.map(commandText), signatures: Object.fromEntries(Object.entries(current).map(([c, e]) => [commandText(c), e.signatures.length])), unrunnableCommands: unrunnableCommands.map(commandText) }));
      else console.log(`ralph verify: ${note}`);
      return written ? 0 : 1;
    }

    // When there are no feedback commands, current is empty; diff still evaluates properly.
    const diff = diffAgainstBaseline(gateBaseline, current);
    // A timed-out command means the gate could not run it, even when the baseline recorded the same timeout.
    const closeoutBlocked = closeout.required && !closeout.satisfied;
    const closeoutNote = closeoutBlocked
      ? 'the PRD is complete but no closeout record matches its criteria revision; run `omc ralph closeout --deslop completed|skipped` before Step 7.6'
      : null;
    // The deslop record is written before Step 7.6, so only a successful final
    // verification ends the run and releases the sibling ralph state.
    const deactivateAfterSuccessfulVerification = () => {
      // A command that could not run proves nothing, so the state is released only when at least one command ran.
      const ranAny = Object.values(current).some((entry) => !entry.unrunnable);
      if (sessionId && closeout.required && closeout.satisfied && ranAny) {
        deactivateRalphStateForCloseout(stateRoot, sessionId, now);
      }
    };
    // When no feedback commands exist, still emit JSON with closeout judgment.
    if (options.json) {
      const noCommandsNote = commands.length === 0 ? 'no feedback commands: declare feedbackCommands in the PRD or add package.json build/lint/test scripts' : null;
      console.log(JSON.stringify({ sessionId: sessionId || null, baselinePresent: Boolean(gateBaseline), commands: commands.map(commandText), newFailures: diff.newSignatures, resolvedFailures: diff.resolvedSignatures, unrunnableCommands: unrunnableCommands.map(commandText), timedOutCommands: timedOutCommands.map(commandText), reusedCommands: reusedCommands.map(commandText), relatedCommands: relatedCommands.map(commandText), closeout, closeoutError: closeoutNote, ...(noCommandsNote ? { note: noCommandsNote } : {}) }));
      const failed = diff.newSignatures.length > 0 || timedOutCommands.length > 0 || closeoutBlocked;
      if (!failed) deactivateAfterSuccessfulVerification();
      return failed ? 1 : 0;
    }
    for (const command of reusedCommands) {
      if (sharedCommands.includes(command)) console.log(`ralph verify: reused a pass of "${commandText(command)}" (same files)`);
      else console.log(`ralph verify: reused the remembered result of "${commandText(command)}" from ${cachePath} (same HEAD and tree)`);
    }
    for (const command of relatedCommands) {
      console.log(`ralph verify: ran only the tests related to the change for "${commandText(command)}"; the full suite runs once every story is complete`);
    }
    // Report no commands case only when not outputting JSON (JSON case is above).
    if (commands.length === 0) {
      const message = 'no feedback commands: declare feedbackCommands in the PRD or add package.json build/lint/test scripts';
      if (closeoutBlocked) {
        console.log(message);
        console.log(closeoutNote);
        return 1;
      } else {
        console.log(message);
        deactivateAfterSuccessfulVerification();
        return 0;
      }
    }

    if (timedOutCommands.length > 0) {
      const budgetSeconds = Math.round((options.timeoutMs ?? DEFAULT_FEEDBACK_TIMEOUT_MS) / 1000);
      console.log(`ralph verify: ${timedOutCommands.length} feedback command(s) timed out after ${budgetSeconds}s; the gate could not complete`);
      for (const command of timedOutCommands) console.log(`  timed out: ${commandText(command)}`);
      console.log('  raise the budget with --timeout <seconds> or OMC_RALPH_VERIFY_TIMEOUT_SECONDS');
      const otherNew = diff.newSignatures.filter((signature) => !signature.endsWith(': <command timed out>'));
      if (otherNew.length > 0 && gateBaseline) {
        console.log(`ralph verify: ${otherNew.length} NEW failure(s) since baseline`);
        for (const signature of otherNew) console.log(`  new: ${signature}`);
      } else if (otherNew.length > 0) {
        // Without a baseline there is nothing to diff against, so these are
        // candidates, not regressions — the same classification the
        // missing-baseline branch below uses. The timeout alone fails the gate.
        console.log(`ralph verify: no baseline for session ${sessionId || '(unknown)'} — ${otherNew.length} failure signature(s) reported as candidates, not regressions`);
        for (const signature of otherNew) console.log(`  candidate: ${signature}`);
      }
      if (closeoutNote) console.log(`ralph verify: ${closeoutNote}`);
      return 1;
    }
    if (!gateBaseline) {
      console.log(`ralph verify: no baseline for session ${sessionId || '(unknown)'} — current failures can serve as the baseline; run with --write-baseline at startup`);
      for (const signature of diff.newSignatures) console.log(`  candidate: ${signature}`);
      if (closeoutNote) {
        console.log(`ralph verify: ${closeoutNote}`);
        return 1;
      }
      if (diff.newSignatures.length === 0) deactivateAfterSuccessfulVerification();
      printAllExitedZero();
      return 0;
    }
    if (diff.newSignatures.length > 0) {
      console.log(`ralph verify: ${diff.newSignatures.length} NEW failure(s) since baseline`);
      for (const signature of diff.newSignatures) console.log(`  new: ${signature}`);
      if (closeoutNote) console.log(`ralph verify: ${closeoutNote}`);
      return 1;
    }
    const stillUnrunnable = unrunnableCommands.filter((command) => gateBaseline.commands[command]?.unrunnable);
    if (stillUnrunnable.length > 0) {
      console.log(`ralph verify: ${stillUnrunnable.length} feedback command(s) remain unrunnable; no comparison was possible`);
      for (const command of stillUnrunnable) console.log(`  unavailable: ${commandText(command)}`);
      if (closeoutNote) console.log(`ralph verify: ${closeoutNote}`);
      if (!closeoutBlocked) deactivateAfterSuccessfulVerification();
      return closeoutBlocked ? 1 : 0;
    }
    const note = diff.resolvedSignatures.length > 0 ? ` (${diff.resolvedSignatures.length} baseline failure(s) resolved)` : '';
    if (closeoutBlocked) {
      console.log(`ralph verify: ${closeoutNote}`);
      return 1;
    }
    deactivateAfterSuccessfulVerification();
    printAllExitedZero();
    console.log(`ralph verify: clean vs baseline${note}${closeout.required ? ' + closeout recorded' : ''}`);
    return 0;
  };

  if (!path) return runGate();
  // When writing the baseline, recordBaseline will acquire its own lock.
  // Only acquire the outer lock for verification (non-write) to serialize concurrent gate runs.
  if (options.writeBaseline) return runGate();
  
  // Two concurrent gates compete for the same machine and can interleave their
  // reads and re-records. Serialize on the baseline itself.
  let lock: ReturnType<typeof acquireFileLockSync> = null;
  let lockError: string | null = null;
  try {
    lock = acquireFileLockSync(lockPathFor(path));
  } catch (error) {
    lockError = error instanceof Error ? error.message : String(error);
  }
  if (!lock) {
    const message = lockError
      ? `could not acquire the session lock (${lockPathFor(path)}): ${lockError}`
      : `another verify is running for session ${sessionId} (${lockPathFor(path)})`;
    console.error(`omc ralph verify: ${message}`);
    if (options.json) {
      // A JSON consumer needs a parseable result for this outcome too.
      console.log(JSON.stringify({ sessionId: sessionId || null, baselinePresent: Boolean(readCurrentBaseline()), commands: [], newFailures: [], resolvedFailures: [], unrunnableCommands: [], error: message }));
    }
    return 1;
  }
  try {
    return runGate();
  } finally {
    releaseFileLockSync(lock);
  }
}
