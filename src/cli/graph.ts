/**
 * Graph command - Execute sealed graph descriptors via graph runtime v2.
 *
 * Thin CLI adapter only: descriptor load/seal/resume-identity checks live
 * here; all execution logic lives in src/graph/runtime/.
 */

import { Command, type CommanderError } from 'commander';
import chalk from 'chalk';
import { ZodError } from 'zod';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { budgetOmcRoot } from '../lib/worktree-paths.js';
import {
  canonicalJson,
  GraphDescriptorValidationError,
  parseSealedGraphDescriptor,
  sealGraphDescriptor,
} from '../graph/descriptor.js';
import type { SealedGraphDescriptor } from '../graph/types.js';
import type { AgentSpend } from '../graph/runtime/executors/agent.js';
import {
  EXIT_CODES,
  FenceError,
  JournalCorruptionError,
} from '../graph/runtime/types.js';
import type { HumanAskRequest, RunOptions, RunResult } from '../graph/runtime/types.js';
import { createStdinApprovalGate } from '../graph/runtime/approval.js';
import {
  createGatePrompter,
  createHumanAskPrompter,
  createRemoteApprovalGate,
  listPendingApprovals,
  readRecordedApprovalDecision,
  withQuestionSettlement,
  writeApprovalDecision,
  writeHumanAnswer,
} from '../graph/runtime/remote-approval.js';
import type { PendingApprovalRecord, SettleOutcome } from '../graph/runtime/remote-approval.js';
import { listRunArtifacts } from '../graph/runtime/human-ask-files.js';
import { fenceText } from '../notifications/formatter.js';
import { createAsciiProgressReporter } from '../graph/runtime/progress.js';
import { outputRouteEnabled } from '../graph/runtime/runner.js';
import { resolveRunDirHandle } from '../graph/runtime/run-dir.js';
import { runGraphGc } from '../graph/runtime/run-gc.js';
import { readRunStatus } from '../graph/runtime/run-status.js';
import type { RunDirHandle } from '../graph/runtime/run-dir.js';
import {
  assertContainedFsSupported,
  readContainedFileNoFollow,
  readFileNoFollow,
} from '../graph/runtime/safe-fs.js';
import {
  addGraphTarget,
  assertGraphTargetsEnabled,
  graphTargetRegistryPath,
  listGraphTargets,
  prepareGraphTarget,
  removeGraphTarget,
} from '../graph/runtime/targets.js';
import type { ResolvedGraphTarget } from '../graph/runtime/targets.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * CLI-only exit code for unmapped runtime crashes (contract violations,
 * aborts) so they never collide with FAILED_TERMINAL (1). Not part of the
 * frozen EXIT_CODES surface.
 */
const CRASH_EXIT_CODE = 70;

const DEFAULT_RUNS_ROOT = '.omc/graph-runs';

/** `omc graph validate` exit code for a draft descriptor that fails validation (CLI-only). */
const INVALID_DESCRIPTOR_EXIT_CODE = 2;

function fail(message: string, code: number): void {
  console.error(chalk.red(`Error: ${message}`));
  process.exitCode = code;
}

/**
 * The prompt and the field list are free text, and the message is sent as Markdown. Each is fenced and clipped on its
 * own, so a clip never cuts a fence. The bounds keep the whole message under Discord's 2000-character limit.
 */
const QUESTION_PROMPT_MAX_BYTES = 800;
const QUESTION_FIELDS_MAX_BYTES = 400;

function clipUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  return bytes.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '');
}

/** A path as one shell word: plain paths as they are, others in single quotes (double quotes on Windows, where cmd.exe passes single quotes through). */
function shellWord(path: string): string {
  if (/^[\w@%+=:,./-]+$/.test(path)) return path;
  return process.platform === 'win32' ? `"${path}"` : `'${path.replace(/'/g, "'\\''")}'`;
}

/**
 * The command that answers a question. A non-default runs root is named, so the command finds the run from any directory.
 */
function answerCommand(record: PendingApprovalRecord, runsRoot: string): string {
  const runsRootArg = runsRoot === DEFAULT_RUNS_ROOT ? '' : ` --runs-root ${shellWord(resolve(runsRoot))}`;
  return `omc graph approvals answer ${record.run_id} ${record.activation_id}${runsRootArg} --input answer.json`;
}

/** Text of a human-ask question for the notification channel: prompt, fields, deadline, answer command. */
function questionMessage(request: HumanAskRequest, record: PendingApprovalRecord, runsRoot: string): string {
  const fieldLines = request.fields.map((field) => {
    const values = field.values === undefined ? '' : `: ${field.values.join(' | ')}`;
    return `- ${field.name} (${field.type}${field.required ? ', required' : ''}${values})`;
  });
  return [
    `Question from graph run \`${record.run_id}\` (node \`${record.node_id}\`).`,
    '',
    fenceText(clipUtf8(request.prompt_text, QUESTION_PROMPT_MAX_BYTES)),
    '',
    'Fields:',
    fenceText(clipUtf8(fieldLines.join('\n'), QUESTION_FIELDS_MAX_BYTES)),
    '',
    `Deadline: ${record.deadline_at ?? 'unknown'}`,
    `Answer: \`${answerCommand(record, runsRoot)}\``,
  ].join('\n');
}

/** Issues of a rejected draft: the descriptor's own list, zod paths, or the raw message. */
function descriptorIssues(error: unknown): string[] {
  if (error instanceof GraphDescriptorValidationError) return [...error.issues];
  if (error instanceof ZodError) {
    return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  return [errorMessage(error)];
}

/**
 * Deterministic warnings for a valid draft. Built-in executors emit a route only with OMC_GRAPH_OUTPUT_ROUTE=on, so
 * conditional and back_edge edges end in route_required without it; human and gate nodes wait for a person or for gh.
 */
function validationWarnings(sealed: SealedGraphDescriptor, descriptorPath: string): string[] {
  const warnings: string[] = [];
  const routeFromOutput = outputRouteEnabled();
  for (const edge of sealed.edges) {
    if (edge.kind === 'conditional' || edge.kind === 'back_edge') {
      warnings.push(
        routeFromOutput
          ? `route_required: edge ${edge.id} (${edge.kind}) needs a route: built-in executors take it from a ROUTE: or SCORE: line of the node result (OMC_GRAPH_OUTPUT_ROUTE=on)`
          : `route_required: edge ${edge.id} (${edge.kind}) needs a route from a custom executor; built-in executors never emit one unless OMC_GRAPH_OUTPUT_ROUTE=on`,
      );
    }
  }
  for (const node of sealed.nodes) {
    if (node.kind === 'human-approval') {
      warnings.push(`node ${node.id} (human-approval) must run interactively: ! omc graph run ${descriptorPath}`);
    } else if (node.kind === 'human-ask') {
      warnings.push(
        `node ${node.id} (human-ask) waits for an answer: omc graph approvals answer; --suspend-when-blocked exits 22 while it waits`,
      );
    } else if (node.kind === 'gate') {
      warnings.push(`node ${node.id} (gate) waits for its condition; a missing or unauthenticated gh keeps a gh gate open`);
    }
  }
  return warnings;
}

/** Checks a draft descriptor without running it: exit 0 with its seal digest, or exit 2 with the issues. */
function validateDescriptor(descriptorPath: string): void {
  let source: string;
  try {
    source = readFileNoFollow(descriptorPath);
  } catch (error) {
    fail(`cannot read descriptor file "${descriptorPath}": ${errorMessage(error)}`, 1);
    return;
  }

  let sealed: SealedGraphDescriptor;
  try {
    sealed = sealGraphDescriptor(JSON.parse(source));
  } catch (error) {
    console.error(`invalid graph descriptor "${descriptorPath}":`);
    for (const issue of descriptorIssues(error)) console.error(`  - ${issue}`);
    process.exitCode = INVALID_DESCRIPTOR_EXIT_CODE;
    return;
  }

  console.log(`Valid graph descriptor ${sealed.run_id}`);
  console.log(`descriptor_hash ${sealed.descriptor_hash}`);
  for (const warning of validationWarnings(sealed, descriptorPath)) {
    console.log(`warning: ${warning}`);
  }
}

/** Runs one `graph target` operation once the OMC_GRAPH_TARGETS switch is on. */
function targetAction(operation: () => void): void {
  try {
    assertGraphTargetsEnabled(process.env);
    operation();
  } catch (error) {
    fail(errorMessage(error), 1);
  }
}

async function loadSealedDescriptor(
  descriptorPath: string,
  runsRoot: string,
): Promise<SealedGraphDescriptor | null> {
  let parsedUser: unknown;
  try {
    parsedUser = JSON.parse(readFileNoFollow(descriptorPath));
  } catch (error) {
    fail(`cannot read descriptor file "${descriptorPath}": ${errorMessage(error)}`, 1);
    return null;
  }

  let fresh: SealedGraphDescriptor;
  try {
    // The when switch is checked below, for new runs only, so a resume works in a shell where it is unset.
    fresh = sealGraphDescriptor(parsedUser, { checkWhenSwitch: false });
  } catch (error) {
    fail(`invalid graph descriptor "${descriptorPath}": ${errorMessage(error)}`, 1);
    return null;
  }

  // Contained run dir (P1-3): the resume probe must not follow a symlinked or
  // traversal-shaped run directory outside the runs root.
  let storedPath: string;
  let runDirHandle: RunDirHandle;
  try {
    runDirHandle = resolveRunDirHandle(runsRoot, fresh.run_id);
    storedPath = join(runDirHandle.path, 'descriptor.json');
  } catch (error) {
    fail(`invalid run directory for run "${fresh.run_id}": ${errorMessage(error)}`, 1);
    return null;
  }
  if (!existsSync(storedPath)) {
    try {
      sealGraphDescriptor(parsedUser);
    } catch (error) {
      fail(`invalid graph descriptor "${descriptorPath}": ${errorMessage(error)}`, 1);
      return null;
    }
    return fresh;
  }

  let stored: SealedGraphDescriptor;
  try {
    stored = parseSealedGraphDescriptor(
      JSON.parse(
        readContainedFileNoFollow(
          runDirHandle,
          'descriptor.json',
        ),
      ),
    );
  } catch (error) {
    fail(`stored descriptor "${storedPath}" is not a valid sealed descriptor: ${errorMessage(error)}`, 1);
    return null;
  }

  // Resume identity: the stored sealed revision must be exactly the one the
  // user asked to run, otherwise resuming would mix revisions (fail closed).
  if (canonicalJson(stored) !== canonicalJson(fresh)) {
    fail(
      `descriptor mismatch for run "${fresh.run_id}": ${storedPath} belongs to a different revision than "${descriptorPath}"`,
      EXIT_CODES.DESCRIPTOR_MISMATCH,
    );
    return null;
  }
  return stored;
}

async function runAction(
  descriptorPath: string,
  runsRoot: string,
  approvalOptions: {
    approvalMode: string;
    approvalTimeout?: number;
    approvalTimeoutPolicy: string;
    checkpoint: boolean;
    suspendWhenBlocked: boolean;
    target?: string;
  } = { approvalMode: 'stdin', approvalTimeoutPolicy: 'deny', checkpoint: false, suspendWhenBlocked: false },
): Promise<void> {
  try {
    // Reject unsupported POSIX before descriptor/run-directory resolution so
    // the fail-closed contract cannot create persistence state as a side
    // effect of a CLI preflight.
    assertContainedFsSupported(process.platform);
  } catch (error) {
    fail(`graph runtime is unavailable on ${process.platform}: ${errorMessage(error)}`, 1);
    return;
  }
  const sealed = await loadSealedDescriptor(descriptorPath, runsRoot);
  if (sealed === null) return;

  const stateRoot = budgetOmcRoot(process.cwd());

  // A named target runs command nodes on the committed revision; without one the run is local.
  let resolvedTarget: ResolvedGraphTarget | undefined;
  try {
    resolvedTarget = prepareGraphTarget({
      env: process.env,
      ...(approvalOptions.target === undefined ? {} : { targetName: approvalOptions.target }),
      runsRoot,
      runId: sealed.run_id,
      repoDir: process.cwd(),
      registryPath: graphTargetRegistryPath(process.cwd()),
      stateRoot,
    });
  } catch (error) {
    fail(errorMessage(error), 1);
    return;
  }

  // Optional pre-run safety net: snapshot the working tree so a denied or
  // failed run can be rolled back. Best-effort — a checkpoint failure must
  // not block the run unless the user asked for one explicitly.
  if (approvalOptions.checkpoint) {
    try {
      const { createCheckpoint } = await import('../features/checkpoint/index.js');
      const id = createCheckpoint(process.cwd(), `before graph run ${sealed.run_id}`);
      console.log(`Checkpoint ${id} created (restore: omc checkpoint rollback ${id}).`);
    } catch (error) {
      fail(`--checkpoint requested but unavailable: ${errorMessage(error)}`, 1);
      return;
    }
  }

  // runGraph is imported lazily so `omc graph --help` does not load the whole
  // runtime, and so this adapter stays decoupled from runtime module order.
  const [{ runGraph }] = await Promise.all([import('../graph/runtime/runner.js')]);

  const approvalMode = approvalOptions.approvalMode ?? 'stdin';
  const timeoutPolicy = approvalOptions.approvalTimeoutPolicy ?? 'deny';
  // Chat questions are recorded and settled only with the chat queue on (OMC_NOTIFY_OUTBOX=1, open-alerts.ts). Off, the graph
  // neither settles nor edits a record that an earlier run with the queue on left behind.
  const { outboxEnabled } = await import('../notifications/outbox.js');
  const settleChatQuestion = outboxEnabled() ? settleChatQuestionDetached : undefined;

  let prompter;
  if (approvalMode === 'remote') {
    prompter = createRemoteApprovalGate({
      runsRoot,
      runId: sealed.run_id,
      ...(approvalOptions.approvalTimeout !== undefined
        ? { timeoutMs: approvalOptions.approvalTimeout * 1000 }
        : {}),
      timeoutPolicy: timeoutPolicy === 'approve' ? 'approved' : 'denied',
      ...(settleChatQuestion === undefined
        ? {}
        : {
            onSettled: (request, outcome) =>
              settleChatQuestion(`approval:${request.run_id}:${request.activation_id}`, outcome),
          }),
      notifier: async (request, record) => {
        // Lazy import keeps `omc graph --help` free of the notifications stack.
        const { notify } = await import('../notifications/index.js');
        const { resolve: resolvePath } = await import('node:path');
        await notify('approval-request', {
          sessionId: record.run_id,
          question: request.prompt_text,
          message:
            `🔔 Approval required for graph run \`${record.run_id}\` ` +
            `(node \`${record.node_id}\`, activation \`${record.activation_id}\`).\n\n` +
            `${request.prompt_text}\n\n` +
            `Reply "approved" or "denied" to decide, or run: ` +
            `omc graph approvals decide ${record.run_id} ${record.activation_id} <approved|denied>`,
          projectPath: process.cwd(),
          reason: `graph approval gate: ${record.node_id}`,
          approval: {
            runsRoot: resolvePath(runsRoot),
            runId: record.run_id,
            activationId: record.activation_id,
          },
        });
      },
    });
  } else {
    prompter = createStdinApprovalGate();
  }

  // Lazy-load executors to keep Agent SDK out of the CLI bundle.
  const { CommandNodeExecutor, installGraphSignalCleanup } = await import('../graph/runtime/executors/command.js');
  const { AgentNodeExecutor } = await import('../graph/runtime/executors/agent.js');

  // Human-ask questions always go through files, whatever the approval mode.
  const askPrompter = createHumanAskPrompter({
    runsRoot,
    runId: sealed.run_id,
    projectRoot: process.cwd(),
    notifier: async (request, record) => {
      const { notify } = await import('../notifications/index.js');
      // Its own event, without approval correlation: a reply to an approval-request is recorded as an approval
      // decision, and a question's answer is only the answer file.
      await notify('human-ask', {
        sessionId: record.run_id,
        question: request.prompt_text,
        message: questionMessage(request, record, runsRoot),
        projectPath: process.cwd(),
        reason: `graph question: ${record.node_id}`,
        subject: `ask:${record.run_id}:${record.activation_id}`,
        // An empty pane and session opt out of the current-pane default: a chat reply must not be typed into a shell.
        tmuxPaneId: '',
        tmuxSession: '',
      });
    },
  });

  // A question is settled `answered` when its answer was polled, `closed` otherwise, as the runner closes it.
  const askSettlement =
    settleChatQuestion === undefined
      ? undefined
      : withQuestionSettlement(askPrompter, (request, outcome) =>
          settleChatQuestion(`ask:${request.run_id}:${request.activation_id}`, outcome),
        );

  // Gates read files and gh; an escalating gate that fails or expires posts one line to the approval-request channel.
  const gatePrompter = createGatePrompter({
    runsRoot,
    runId: sealed.run_id,
    notifier: async (message) => {
      const { notify } = await import('../notifications/index.js');
      await notify('approval-request', {
        sessionId: sealed.run_id,
        question: message,
        message,
        projectPath: process.cwd(),
        reason: 'graph gate',
        // No approval reference: a chat reply is not an approval decision, so it must not be typed into the pane that runs the graph.
        tmuxPaneId: '',
        tmuxSession: '',
      });
    },
  });

  const startedAt = new Date().toISOString();
  const spend = new GraphRunSpend(stateRoot, startedAt, graphRunSpentBefore(stateRoot, sealed.run_id), (spentUsd) =>
    setGraphRunState(stateRoot, sealed.run_id, true, spentUsd, startedAt),
  );
  const signal = installGraphSignalCleanup();
  const options: RunOptions = {
    runsRoot,
    executors: [
      new CommandNodeExecutor(process.cwd(), resolvedTarget),
      new AgentNodeExecutor(undefined, resolvedTarget?.workdir, spend),
    ],
    prompter,
    askPrompter: askSettlement?.prompter ?? askPrompter,
    gatePrompter,
    suspendWhenBlocked: approvalOptions.suspendWhenBlocked,
    reporter: createAsciiProgressReporter(),
    // AbortSignal only when OMC_GRAPH_SIGNAL_CLEANUP=1 (see installGraphSignalCleanup).
    ...(signal === undefined ? {} : { signal }),
  };

  // A run that a signal kills keeps active: true, but its pid is dead by then, so the unattended modes do not count it.
  setGraphRunState(stateRoot, sealed.run_id, true, spend.spent, startedAt);
  try {
    const result: RunResult = await runGraph(sealed, options);
    process.exitCode = result.exit_code;
  } catch (error) {
    // Normative exit codes for failures the runner surfaces as thrown errors.
    if (error instanceof JournalCorruptionError) {
      fail(errorMessage(error), EXIT_CODES.CORRUPT_JOURNAL);
      return;
    }
    if (error instanceof FenceError) {
      fail(errorMessage(error), EXIT_CODES.FENCED_OUT);
      return;
    }
    fail(`[crash] ${errorMessage(error)}`, CRASH_EXIT_CODE);
  } finally {
    if (spend.wasRefused) writeGraphBudgetReport(stateRoot, sealed.run_id, spend);
    setGraphRunState(stateRoot, sealed.run_id, false, spend.spent, startedAt);
    await askSettlement?.settled();
  }
}

/**
 * Arguments of the child that settles a chat question with open-alerts.ts. The child imports the module that sits next to
 * moduleUrl. In the CLI and MCP bundles (bridge/*.cjs) that module is in the package's dist build, where the bundle's
 * import.meta.url points one level too shallow; flushChildArgs (outbox.ts) recognises the bundles the same way.
 */
export function settleChildArgs(moduleUrl: string, subject: string, outcome: SettleOutcome): string[] {
  const file = fileURLToPath(moduleUrl);
  const base = basename(file);
  const bundled = basename(dirname(file)) === 'bridge' && (base === 'cli.cjs' || base === 'mcp-server.cjs');
  const openAlertsUrl = new URL(bundled ? '../dist/notifications/open-alerts.js' : '../notifications/open-alerts.js', moduleUrl).href;
  const childSource = `import(${JSON.stringify(openAlertsUrl)})\n` +
    `  .then((alerts) => alerts.settleAlert(${JSON.stringify(subject)}, ${JSON.stringify(outcome)}))\n` +
    `  .catch(() => {});`;
  return ['--input-type=module', '-e', childSource];
}

/**
 * Settles a chat question in a detached process (open-alerts.ts), as the session end does: the edit makes its own requests and
 * retries, so the command never waits for it. Never throws.
 */
async function settleChatQuestionDetached(subject: string, outcome: SettleOutcome): Promise<void> {
  try {
    const child = spawn(process.execPath, settleChildArgs(import.meta.url, subject, outcome), {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // Best effort: the chat message keeps its state.
  }
}

// The same window as RUN_LIMIT_SLACK_MS in scripts/lib/run-budget.mjs.
const RUN_LIMIT_SLACK_MS = 10 * 60 * 1000;

/**
 * One state file per run: <state>/state/graph-runs/<run_id>.json. The budget hooks read it as an unattended mode
 * (GUARDED_MODES in scripts/lib/unattended-mode.mjs) while `active` is set and `pid` is alive. spent_usd carries the
 * spend over a resume. The field names are shared with scripts/lib/unattended-mode.mjs and src/cli/commands/budget.ts.
 */
function setGraphRunState(stateRoot: string, runId: string, active: boolean, spentUsd: number, startedAt: string): void {
  const dir = join(stateRoot, 'state', 'graph-runs');
  mkdirSync(dir, { recursive: true });
  const state = {
    active,
    run_id: runId,
    pid: process.pid,
    started_at: startedAt,
    updated_at: new Date().toISOString(),
    spent_usd: spentUsd,
  };
  writeFileSync(join(dir, `${encodeURIComponent(runId)}.json`), `${JSON.stringify(state)}\n`);
}

function graphRunSpentBefore(stateRoot: string, runId: string): number {
  try {
    const path = join(stateRoot, 'state', 'graph-runs', `${encodeURIComponent(runId)}.json`);
    const state = JSON.parse(readFileSync(path, 'utf8'));
    return typeof state.spent_usd === 'number' && state.spent_usd >= 0 ? state.spent_usd : 0;
  } catch {
    return 0;
  }
}

/**
 * The run limit file as a graph run sees it: missing (removed by `omc budget usd 0`, or never set), set for this graph run, or
 * set for another run, which says nothing about this one.
 */
type RunLimitFile = { kind: 'missing' } | { kind: 'other' } | { kind: 'this'; usd: number | null };

function readRunLimitFile(stateRoot: string, startedAt: string): RunLimitFile {
  const path = join(stateRoot, 'state', 'run-limit.json');
  if (!existsSync(path)) return { kind: 'missing' };
  try {
    const file = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    const setAt = Date.parse(file?.started_at);
    if (file?.mode !== 'graph' || !Number.isFinite(setAt) || setAt < Date.parse(startedAt) - RUN_LIMIT_SLACK_MS) return { kind: 'other' };
    return { kind: 'this', usd: typeof file.usd === 'number' && file.usd > 0 ? file.usd : null };
  } catch {
    return { kind: 'other' };
  }
}

/**
 * Spend of one graph run. Agent nodes stop starting once it reaches the limit; a null limit is not enforced.
 * The limit is bound at the start of the run. A run limit file set for this run, such as `omc budget usd` in another terminal, changes
 * it for the next node; a removed file clears the file part; a file set for another run leaves it as it was.
 */
export class GraphRunSpend implements AgentSpend {
  private spentUsd: number;
  private refused = false;
  private refusedLimitUsd: number | null = null;
  private fileUsd: number | null = null;
  private fileApplies = false;

  constructor(
    private readonly stateRoot: string,
    private readonly startedAt: string,
    spentUsd: number,
    private readonly persist: (spentUsd: number) => void,
  ) {
    this.spentUsd = spentUsd;
    this.readRunLimit();
  }

  private readRunLimit(): void {
    const file = readRunLimitFile(this.stateRoot, this.startedAt);
    if (file.kind === 'missing') {
      this.fileUsd = null;
      this.fileApplies = false;
    } else if (file.kind === 'this') {
      this.fileUsd = file.usd;
      this.fileApplies = true;
    }
  }

  /** The limit now, or null when it is not enforced. */
  get limitUsd(): number | null {
    this.readRunLimit();
    const amounts: number[] = [];
    const envUsd = Number(process.env.OMC_RUN_BUDGET_USD);
    if (Number.isFinite(envUsd) && envUsd > 0) amounts.push(envUsd);
    if (this.fileUsd !== null) amounts.push(this.fileUsd);
    const enforce = process.env.OMC_BUDGET_ENFORCE || (this.fileApplies ? 'hard' : 'shadow');
    if (enforce !== 'hard') return null;
    return amounts.length > 0 ? Math.min(...amounts) : null;
  }

  /** The limit in force at the last refusal; the report states this one. */
  get refusalLimitUsd(): number | null {
    return this.refusedLimitUsd;
  }

  get spent(): number {
    return this.spentUsd;
  }

  /** True once an agent node was refused for the limit; a later raise of the limit does not clear it. */
  get wasRefused(): boolean {
    return this.refused;
  }

  exhausted(): boolean {
    const limitUsd = this.limitUsd;
    if (limitUsd === null || this.spentUsd < limitUsd) return false;
    this.refused = true;
    this.refusedLimitUsd = limitUsd;
    return true;
  }

  add(usd: number): void {
    this.spentUsd += usd;
    this.persist(this.spentUsd);
  }
}

/** The report the budget hooks point to. Agent nodes that had not started failed without a model call. */
export function writeGraphBudgetReport(stateRoot: string, runId: string, spend: GraphRunSpend): void {
  const lines = [
    `# Budget report: graph run ${runId}`,
    '',
    `Spent ~${spend.spent.toFixed(4)} USD of ${spend.refusalLimitUsd ?? spend.limitUsd} USD. Agent nodes that had not started failed without a model call; command nodes ran as usual.`,
    '',
    'To continue: set OMC_RUN_BUDGET_USD to a higher amount, change run_id in the descriptor to a new one, and run `omc graph run` again. A new run_id starts the graph from the beginning, so command nodes run again.',
    '',
  ];
  writeFileSync(join(stateRoot, 'state', 'budget-report.md'), lines.join('\n'));
}

/**
 * Returns the `graph` command:
 *
 *   omc graph run <descriptorPath> [--runs-root <dir>]
 *   omc graph validate <descriptorPath>
 */
export function graphCommand(): Command {
  const command = new Command('graph');
  command.description('Execute sealed graph descriptors (graph runtime v2)');

  command
    .command('run <descriptorPath>')
    .description('Run a graph descriptor with kill/resume support')
    .option('--runs-root <dir>', 'Directory holding per-run state', '.omc/graph-runs')
    .option(
      '--approval-mode <mode>',
      'Approval gate style: stdin (interactive y/n) or remote (file-backed + notification)',
      'stdin',
    )
    .option(
      '--approval-timeout <seconds>',
      'Remote approvals: max seconds to wait for a decision (default: wait forever)',
      (value: string) => Number(value),
    )
    .option(
      '--approval-timeout-policy <policy>',
      'Remote approvals: resolution for an expired request: deny (default, fail-closed) or approve',
      'deny',
    )
    .option(
      '--checkpoint',
      'Snapshot the working tree before the run (restore with omc checkpoint rollback)',
      false,
    )
    .option(
      '--suspend-when-blocked',
      'Exit 22 when nothing runs and only human-ask questions wait; rerun with the same run id to resume',
      false,
    )
    .option(
      '--target <name>',
      'Run command nodes on a named graph target at the committed revision, as a git archive (requires OMC_GRAPH_TARGETS=1)',
    )
    .addHelpText(
      'after',
      `
Examples:
  $ omc graph run ./my-graph.json
  $ omc graph run ./my-graph.json --runs-root .omc/graph-runs
  $ omc graph run ./my-graph.json --approval-mode remote --approval-timeout 3600

Exit codes:
  0   run succeeded
  1   failed terminal
  19  fenced out by another owner
  20  corrupt journal
  21  descriptor mismatch on resume
  22  suspended: waiting for human answers or gates (--suspend-when-blocked)
  70  runtime crash (unmapped error)`,
    )
    .action(
      async (
        descriptorPath: string,
        options: {
          runsRoot: string;
          approvalMode: string;
          approvalTimeout?: number;
          approvalTimeoutPolicy: string;
          checkpoint: boolean;
          suspendWhenBlocked: boolean;
          target?: string;
        },
      ) => {
        if (!['stdin', 'remote'].includes(options.approvalMode)) {
          fail(`invalid --approval-mode "${options.approvalMode}" (expected stdin or remote)`, 1);
          return;
        }
        if (!['deny', 'approve'].includes(options.approvalTimeoutPolicy)) {
          fail(`invalid --approval-timeout-policy "${options.approvalTimeoutPolicy}" (expected deny or approve)`, 1);
          return;
        }
        if (
          options.approvalTimeout !== undefined &&
          (!Number.isFinite(options.approvalTimeout) || options.approvalTimeout <= 0)
        ) {
          fail(`invalid --approval-timeout "${options.approvalTimeout}" (expected a positive number of seconds)`, 1);
          return;
        }
        await runAction(descriptorPath, options.runsRoot, options);
      },
    );

  command
    .command('validate <descriptorPath>')
    .description('Check a draft graph descriptor without running it and print its seal digest')
    .addHelpText(
      'after',
      `
Exit codes:
  0   valid (warnings may follow)
  1   descriptor file cannot be read
  2   invalid descriptor (issues listed)`,
    )
    .action((descriptorPath: string) => {
      validateDescriptor(descriptorPath);
    });

  const approvals = command
    .command('approvals')
    .description('List and decide pending human-approval gates for graph runs');

  approvals
    .command('list')
    .description('List pending approval requests across all runs')
    .option('--runs-root <dir>', 'Directory holding per-run state', '.omc/graph-runs')
    .action(async (options: { runsRoot: string }) => {
      const entries = listPendingApprovals(options.runsRoot);
      if (entries.length === 0) {
        console.log('No pending approvals.');
        return;
      }
      for (const entry of entries) {
        console.log(
          `${chalk.bold(entry.run_id)}  ${chalk.cyan(entry.activation_id)}  node=${entry.node_id}  created=${entry.created_at}`,
        );
        console.log(`  ${entry.prompt_text.replace(/\n/g, '\n  ')}`);
        console.log(
          entry.kind === 'answer'
            ? `  answer: ${answerCommand(entry, options.runsRoot)}`
            : `  decide: omc graph approvals decide ${entry.run_id} ${entry.activation_id} <approved|denied>`,
        );
      }
    });

  approvals
    .command('answer <runId> <activationId>')
    .description('Answer one pending human-ask question from a JSON object file')
    .requiredOption('--input <file>', 'JSON object with the answer fields')
    .option('--runs-root <dir>', 'Directory holding per-run state', '.omc/graph-runs')
    .option('--by <who>', 'Record who answered')
    .action((runId: string, activationId: string, options: { input: string; runsRoot: string; by?: string }) => {
      let input: unknown;
      try {
        input = JSON.parse(readFileNoFollow(options.input));
      } catch (error) {
        fail(`cannot read answer file "${options.input}": ${errorMessage(error)}`, 1);
        return;
      }
      try {
        writeHumanAnswer({
          runsRoot: options.runsRoot,
          runId,
          activationId,
          input,
          projectRoot: process.cwd(),
          ...(options.by !== undefined ? { decidedBy: options.by } : {}),
        });
        console.log(`Recorded answer for ${chalk.cyan(activationId)} (run ${runId}).`);
      } catch (error) {
        fail(`cannot record answer: ${errorMessage(error)}`, 1);
      }
    });

  approvals
    .command('decide <runId> <activationId> <decision>')
    .description('Write an approval decision for one pending gate (approved|denied)')
    .option('--runs-root <dir>', 'Directory holding per-run state', '.omc/graph-runs')
    .option('--by <who>', 'Record who made the decision')
    .option(
      '--rollback <checkpointId>',
      'After recording a denial, roll the working tree back to a checkpoint (omc checkpoint create/list)',
    )
    .option(
      '--force',
      'With --rollback: discard uncommitted changes made after the checkpoint',
      false,
    )
    .action(
      async (
        runId: string,
        activationId: string,
        decision: string,
        options: { runsRoot: string; by?: string; rollback?: string; force: boolean },
      ) => {
        if (decision !== 'approved' && decision !== 'denied') {
          fail(`invalid decision "${decision}" (expected approved or denied)`, 1);
          return;
        }
        try {
          const record = writeApprovalDecision(
            options.runsRoot,
            runId,
            activationId,
            decision,
            options.by,
          );
          console.log(
            `Recorded ${chalk.bold(record.decision)} for ${chalk.cyan(activationId)} (run ${runId}).`,
          );
        } catch (error) {
          // A repeated denial that asks for a rollback goes on to the rollback: the recorded denial stands.
          // Any other decision, or a repeat without --rollback, is still refused.
          if (
            options.rollback === undefined
            || decision !== 'denied'
            || readRecordedApprovalDecision(options.runsRoot, runId, activationId) !== 'denied'
          ) {
            fail(`cannot record decision: ${errorMessage(error)}`, 1);
            return;
          }
          console.log(`Denial for ${chalk.cyan(activationId)} (run ${runId}) is already recorded.`);
        }
        if (options.rollback !== undefined) {
          if (decision === 'approved') {
            fail('--rollback applies to denied runs only; refusing to discard work on approval', 1);
            return;
          }
          try {
            const { rollbackToCheckpoint } = await import('../features/checkpoint/index.js');
            rollbackToCheckpoint(process.cwd(), options.rollback, options.force);
            console.log(`Rolled back working tree to ${chalk.bold(options.rollback)}.`);
          } catch (error) {
            fail(`decision recorded, but rollback failed: ${errorMessage(error)}`, 1);
          }
        }
      },
    );

  // Commander usage failures exit 2 for these two read/maintenance commands (their documented
  // usage code); help and version stay 0. The rethrown CommanderError is caught by the program
  // parse wrapper in cli/index.ts.
  const remapUsageExit = (error: CommanderError): never => {
    error.exitCode =
      error.code === 'commander.helpDisplayed' || error.code === 'commander.version' || error.code === 'commander.help'
        ? 0
        : 2;
    throw error;
  };

  command
    .command('status <runId>')
    .description('Print the derived state of one graph run as JSON (read-only)')
    .option('--runs-root <dir>', 'Directory holding per-run state', '.omc/graph-runs')
    .exitOverride(remapUsageExit)
    .action((runId: string, options: { runsRoot: string }) => {
      const outcome = readRunStatus({ runId, runsRoot: options.runsRoot });
      if (outcome.stderr !== '') process.stderr.write(outcome.stderr);
      if (outcome.stdout !== '') process.stdout.write(outcome.stdout);
      process.exitCode = outcome.exitCode;
    });

  command
    .command('artifacts <runId>')
    .description('List files published by human-ask answers of one run (copy them with --to)')
    .option('--runs-root <dir>', 'Directory holding per-run state', '.omc/graph-runs')
    .option('--to <dir>', 'Copy every artifact into this directory')
    .action((runId: string, options: { runsRoot: string; to?: string }) => {
      let artifacts: ReturnType<typeof listRunArtifacts>;
      try {
        artifacts = listRunArtifacts(resolveRunDirHandle(options.runsRoot, runId));
      } catch (error) {
        fail(`cannot list artifacts: ${errorMessage(error)}`, 1);
        return;
      }
      if (artifacts.length === 0) {
        console.log('No published artifacts.');
        return;
      }
      const destination = options.to;
      if (destination !== undefined) {
        // Every name is checked before the first copy, so a refused run copies nothing.
        const clashes = artifacts.filter(artifact => existsSync(join(destination, artifact.name))).map(artifact => artifact.name);
        if (clashes.length > 0) {
          fail(`cannot copy artifacts: already in ${destination}: ${clashes.join(', ')}`, 1);
          return;
        }
      }
      for (const artifact of artifacts) {
        console.log(`${artifact.sha256}  ${artifact.size}  ${artifact.name}`);
      }
      if (destination !== undefined) {
        try {
          mkdirSync(destination, { recursive: true });
          for (const artifact of artifacts) {
            // wx: never follow a link or overwrite a file already at the destination.
            writeFileSync(join(destination, artifact.name), artifact.bytes, { flag: 'wx' });
          }
        } catch (error) {
          fail(`cannot copy artifacts: ${errorMessage(error)}`, 1);
        }
      }
    });

  command
    .command('gc')
    .description('Remove expired final graph runs (dry run unless OMC_GRAPH_GC=1)')
    .option(
      '--runs-root <dir>',
      'Runs root, must be named .omc/graph-runs (default: OMC_GRAPH_RUNS_ROOT or .omc/graph-runs)',
    )
    .option('--retention-days <N>', 'Days a final run is kept, positive integer (default: OMC_GRAPH_RETENTION_DAYS or 7)')
    .option('--current <runId>', 'Run id that is never removed')
    .option(
      '--repair-torn-wal',
      'Move a torn last journal line to a copy beside the journal (also OMC_GRAPH_REPAIR_TORN_WAL=1)',
    )
    .option('--json', 'Print the result as JSON')
    .exitOverride(remapUsageExit)
    .action(
      (options: {
        runsRoot?: string;
        retentionDays?: string;
        current?: string;
        repairTornWal?: boolean;
        json?: boolean;
      }) => {
        process.exitCode = runGraphGc(
          {
            runsRoot: options.runsRoot,
            retentionDays: options.retentionDays,
            current: options.current ?? null,
            repairTornWal: options.repairTornWal === true,
            json: options.json === true,
          },
          process.env,
          process.stdout,
          process.stderr,
        );
      },
    );

  const target = command
    .command('target')
    .description('Manage named graph execution targets (requires OMC_GRAPH_TARGETS=1)');

  target
    .command('add <name>')
    .description('Add a named target that runs command nodes in a container or a Kubernetes pod')
    .requiredOption('--kind <kind>', 'docker, podman or kubernetes')
    .requiredOption('--image <image>', 'container image with the tools the command nodes need')
    .option('--namespace <name>', 'Kubernetes namespace (kubernetes only)')
    .option('--context <name>', 'kubectl context (kubernetes only)')
    .action(
      (
        name: string,
        options: { kind: string; image: string; namespace?: string; context?: string },
      ) =>
        targetAction(() => {
          addGraphTarget(graphTargetRegistryPath(process.cwd()), name, options);
          console.log(`Added graph target ${chalk.bold(name)}.`);
        }),
    );

  target
    .command('list')
    .description('List registered graph targets')
    .action(() =>
      targetAction(() => {
        const targets = listGraphTargets(graphTargetRegistryPath(process.cwd()));
        const names = Object.keys(targets);
        if (names.length === 0) {
          console.log('No graph targets registered.');
          return;
        }
        for (const name of names) {
          console.log(`${chalk.bold(name)}  ${JSON.stringify(targets[name])}`);
        }
      }),
    );

  target
    .command('remove <name>')
    .description('Remove a named graph target')
    .action((name: string) =>
      targetAction(() => {
        removeGraphTarget(graphTargetRegistryPath(process.cwd()), name);
        console.log(`Removed graph target ${chalk.bold(name)}.`);
      }),
    );

  return command;
}
