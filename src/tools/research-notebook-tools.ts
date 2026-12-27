/**
 * research_start, research_exec and research_complete: a research run with a notebook. research_exec runs Python code in
 * a persistent interpreter outside the python_repl sandbox (see lib/research-runner.ts). Each run is one folder under
 * .omc/research/runs/<researchSessionID>/ (lib/research-notebook.ts). Registered with the research group
 * (OMC_ENABLE_TOOLS=research), in buildOptInTools.
 */

import { mkdir } from 'fs/promises';
import { isAbsolute, join } from 'path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { isPythonSandboxEnabled } from '../lib/security-config.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import {
  appendCell,
  countSuccessfulNotebookRuns,
  createRunFiles,
  executionCell,
  readNotebook,
  readRun,
  reportFilePath,
  researchRunDir,
  synthesizeResearchReport,
  timeoutCell,
  writeRun,
  type ResearchRun,
} from '../lib/research-notebook.js';
import {
  ResearchRunnerStartError,
  ResearchRunnerTimeoutError,
  executeInResearchRunner,
  stopResearchRunner,
  type RunnerReply,
} from '../lib/research-runner.js';
import { LockTimeoutError, withLock } from './python-repl/session-lock.js';
import { uncertainClaimIds } from './research-ledger-tools.js';

const QUEUE_TIMEOUT_MS = 30_000;
const DEFAULT_MIN_SUCCESSFUL_RUNS = 1;
const DEFAULT_TIMEOUT_SECONDS = 60;
// The result of research_exec is capped at this many bytes, the frame of the untrusted text included.
const EXEC_RESULT_MAX_BYTES = 16 * 1024;
// Budgets of the sections inside that result. The error keeps its name and message at the head, stderr has its own
// section, and stdout gets what the other sections leave.
const EXEC_ERROR_MAX_BYTES = 8 * 1024;
const EXEC_STDERR_MAX_BYTES = 4 * 1024;
const EXEC_SECTION_RESERVE_BYTES = 64;
const FRAME_META = { tool: 'research_exec', source: 'python' };

const researchStartSchema = {
  researchSessionID: z.string().min(1).describe('Run id, a safe folder name'),
  title: z.string().min(1).max(200).describe('Report title'),
  goal: z.string().min(1).max(2000).describe('What the run must establish'),
  dataPath: z.string().min(1).max(1000).optional().describe('Project file the code may read'),
};

const researchExecSchema = {
  researchSessionID: z.string().min(1).describe('Run id'),
  code: z.string().min(1).max(100_000).describe('Python code'),
  timeout: z.number().int().min(1).max(600).default(DEFAULT_TIMEOUT_SECONDS).describe('Seconds, 1-600'),
};

const researchCompleteSchema = {
  researchSessionID: z.string().min(1).describe('Run id'),
  summary: z.string().min(1).max(4000).describe('Findings summary'),
  final: z.boolean().default(true).describe('false: draft and pause; true: close'),
};

const startInput = z.object(researchStartSchema);
const execInput = z.object(researchExecSchema);
const completeInput = z.object(researchCompleteSchema);
type StartInput = z.infer<typeof startInput>;
type ExecInput = z.infer<typeof execInput>;
type CompleteInput = z.infer<typeof completeInput>;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const text = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }] });
const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolves dataPath against the project root, then applies the project check of resolveToolFile. */
function resolveDataPath(dataPath: string): string {
  const root = validateWorkingDirectory();
  return resolveToolFile(isAbsolute(dataPath) ? dataPath : join(root, dataPath), { insideProject: true });
}

async function runStart(input: StartInput): Promise<ToolResult> {
  const runDir = researchRunDir(input.researchSessionID);
  let dataPath: string | null = null;
  if (input.dataPath !== undefined) {
    try {
      dataPath = resolveDataPath(input.dataPath);
    } catch (error) {
      return fail(`research_start: dataPath ${errorMessage(error)}`);
    }
  }
  return withLock(
    input.researchSessionID,
    async () => {
      if ((await readRun(runDir)) !== null) return fail(`research_start: run ${input.researchSessionID} already exists`);
      await mkdir(runDir, { recursive: true });
      const now = new Date().toISOString();
      const run: ResearchRun = {
        researchSessionID: input.researchSessionID,
        title: input.title,
        goal: input.goal,
        dataPath,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      };
      await createRunFiles(runDir, run);
      return text(
        `research run ${input.researchSessionID} started. research_exec runs Python code outside the sandbox, ` +
          'with the project root as working directory. python_repl does not import modules or read files.',
      );
    },
    QUEUE_TIMEOUT_MS,
  );
}

function execResult(reply: RunnerReply): ToolResult {
  const bytes = (value: string): number => Buffer.byteLength(value, 'utf-8');
  const budget = EXEC_RESULT_MAX_BYTES - bytes(frameUntrusted('', FRAME_META));
  const errorBody =
    reply.error === null
      ? ''
      : [`${reply.error.name}: ${reply.error.message}`, reply.error.traceback].filter((part) => part.length > 0).join('\n');
  const error =
    errorBody.length > 0 ? capToolText(errorBody, Math.min(EXEC_ERROR_MAX_BYTES, budget - EXEC_SECTION_RESERVE_BYTES)) : '';
  const stderr =
    reply.stderr.length > 0
      ? `--- stderr ---\n${capToolText(
          reply.stderr,
          Math.min(EXEC_STDERR_MAX_BYTES, budget - bytes(error) - EXEC_SECTION_RESERVE_BYTES),
        )}`
      : '';
  const stdout =
    reply.stdout.length > 0
      ? capToolText(reply.stdout, budget - bytes(error) - bytes(stderr) - EXEC_SECTION_RESERVE_BYTES)
      : '';
  const sections = [stdout, stderr, error].filter((section) => section.length > 0);
  const framed = frameUntrusted(sections.length > 0 ? sections.join('\n') : '(no output)', FRAME_META);
  return reply.success ? text(framed) : { content: [{ type: 'text', text: framed }], isError: true };
}

async function runExec(input: ExecInput): Promise<ToolResult> {
  if (isPythonSandboxEnabled()) {
    return fail(
      'research_exec is off while the Python sandbox is on (the pythonSandbox setting, OMC_SECURITY=strict). ' +
        'Use python_repl for this run.',
    );
  }
  const runDir = researchRunDir(input.researchSessionID);
  const runId = input.researchSessionID;
  return withLock(
    runId,
    async () => {
      const run = await readRun(runDir);
      if (run === null) return fail(`research_exec: no research run ${runId}; call research_start first`);
      if (run.status === 'closed') return fail(`research_exec: run ${runId} is closed`);
      if (run.status === 'incomplete') {
        // A drafted run goes on with this call. Its cells are recorded from now on, also when the call times out or fails.
        run.status = 'active';
        run.updatedAt = new Date().toISOString();
        await writeRun(runDir, run);
      }
      const timeoutMs = input.timeout * 1000;
      let reply: RunnerReply;
      try {
        reply = await executeInResearchRunner(runId, validateWorkingDirectory(), input.code, timeoutMs);
      } catch (error) {
        if (error instanceof ResearchRunnerStartError) return fail(`research_exec: ${error.message}`);
        if (error instanceof ResearchRunnerTimeoutError) {
          await appendCell(runDir, timeoutCell('research_exec', input.code, input.timeout));
          return fail(
            `research_exec: the code ran longer than ${input.timeout} seconds and was stopped. ` +
              `The interpreter state of run ${runId} is lost; the next research_exec starts a new interpreter.`,
          );
        }
        await appendCell(
          runDir,
          executionCell({
            source: 'research_exec',
            code: input.code,
            success: false,
            stdout: '',
            stderr: '',
            error: { name: error instanceof Error ? error.name : 'Error', message: errorMessage(error), traceback: '' },
          }),
        );
        return fail(`research_exec: ${errorMessage(error)}`);
      }
      await appendCell(
        runDir,
        executionCell({
          source: 'research_exec',
          code: input.code,
          success: reply.success,
          stdout: reply.stdout,
          stderr: reply.stderr,
          error: reply.error,
        }),
      );
      return execResult(reply);
    },
    QUEUE_TIMEOUT_MS,
  );
}

/** OMC_RESEARCH_MIN_RUNS: the successful cells that final=true needs. Default 1; 0 turns the check off. */
function minSuccessfulRuns(): number {
  const raw = process.env.OMC_RESEARCH_MIN_RUNS?.trim();
  if (raw === undefined || raw === '') return DEFAULT_MIN_SUCCESSFUL_RUNS;
  if (!/^\d+$/.test(raw)) throw new Error(`OMC_RESEARCH_MIN_RUNS must be a whole number, got "${raw}"`);
  return Number(raw);
}

async function runComplete(input: CompleteInput): Promise<ToolResult> {
  const runId = input.researchSessionID;
  const runDir = researchRunDir(runId);
  return withLock(
    runId,
    async () => {
      const run = await readRun(runDir);
      if (run === null) return fail(`research_complete: no research run ${runId}; call research_start first`);
      if (run.status === 'closed') return fail(`research_complete: run ${runId} is already closed`);
      const notebook = await readNotebook(runDir);
      if (input.final) {
        const minRuns = minSuccessfulRuns();
        const successful = countSuccessfulNotebookRuns(notebook);
        if (successful < minRuns) {
          return fail(
            `research_complete: final=true needs at least ${minRuns} successful run(s) in the notebook; ` +
              `it has ${successful}. Use final=false for a draft.`,
          );
        }
        const uncertain = await uncertainClaimIds(runId);
        if (uncertain.length > 0) {
          return fail(
            'research_complete: final=true needs an accepted or rejected verdict for every claim; ' +
              `uncertain: ${uncertain.join(', ')}. Add evidence with research_ledger, or use final=false.`,
          );
        }
      }
      const now = new Date().toISOString();
      const report = synthesizeResearchReport({
        title: run.title,
        summary: input.summary,
        notebook,
        dataPath: run.dataPath,
        generatedAt: now,
      });
      atomicWriteFileSync(reportFilePath(runDir), report);
      run.status = input.final ? 'closed' : 'incomplete';
      run.updatedAt = now;
      await writeRun(runDir, run);
      await stopResearchRunner(runId);
      return text(`${input.final ? 'Final' : 'Draft'} report written: ${reportFilePath(runDir)}`);
    },
    QUEUE_TIMEOUT_MS,
  );
}

/** Runs an operation and turns a thrown error (or a lock that stayed busy) into an isError result. */
async function guarded(name: string, operation: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof LockTimeoutError) return fail(`${name}: the research run is busy, try again later`);
    return fail(`${name}: ${errorMessage(error)}`);
  }
}

export const researchStartTool = {
  name: 'research_start',
  description: 'Start a research run with a notebook and a goal. Then use research_exec.',
  annotations: { readOnlyHint: false, destructiveHint: false },
  schema: researchStartSchema,
  handler: async (args: unknown): Promise<ToolResult> => {
    const parsed = startInput.safeParse(args ?? {});
    if (!parsed.success) return fail(`research_start: ${issues(parsed.error)}`);
    return guarded('research_start', () => runStart(parsed.data));
  },
};

export const researchExecTool = {
  name: 'research_exec',
  description:
    'Run Python outside the sandbox in the run: files and imports work, state persists, each call adds a notebook cell.',
  annotations: { readOnlyHint: false, destructiveHint: true },
  schema: researchExecSchema,
  handler: async (args: unknown): Promise<ToolResult> => {
    const parsed = execInput.safeParse(args ?? {});
    if (!parsed.success) return fail(`research_exec: ${issues(parsed.error)}`);
    return guarded('research_exec', () => runExec(parsed.data));
  },
};

export const researchCompleteTool = {
  name: 'research_complete',
  description: 'Write the run report from the notebook. final=false drafts and pauses the run; final=true closes it.',
  annotations: { readOnlyHint: false, destructiveHint: false },
  schema: researchCompleteSchema,
  handler: async (args: unknown): Promise<ToolResult> => {
    const parsed = completeInput.safeParse(args ?? {});
    if (!parsed.success) return fail(`research_complete: ${issues(parsed.error)}`);
    return guarded('research_complete', () => runComplete(parsed.data));
  },
};

function issues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
}
