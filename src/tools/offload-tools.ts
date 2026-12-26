/**
 * offload_task: one named task (a built-in summary or log digest, a task of the profile's offload.tasks table, or a generated file) on a
 * cheaper model. The offload worker (scripts/provider/provider-offload.cjs) reads the files, so their text does not enter
 * the context of the agent. The answer comes back as untrusted output, and its last line is the cost of the call.
 * Registered only when the offload group is named in OMC_ENABLE_TOOLS.
 */
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import { singleErrorBlock } from '../agents/prompt-helpers.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import type { ToolDef } from '../mcp/tool-registry.js';
import { capToolText, frameUntrusted } from './tool-output.js';

/** The worker has its own limit of 120 s per call; the tool waits a little longer before it kills the worker. */
const WORKER_WAIT_MS = 125_000;
/** The answer that reaches the agent, in bytes, before the untrusted frame. */
const RESULT_BYTES = 16_384;

interface WorkerAnswer {
  ok: boolean;
  kind?: string;
  text?: string;
  usage?: { input: number; output: number };
  host?: string;
  model?: string;
  error?: string;
}

const inputShape = {
  task: z.string().min(1).describe('Name of a built-in task (summary, log-digest) or of a task in offload.tasks'),
  text: z.string().optional().describe('Question, or specification for generate'),
  files: z.array(z.string()).optional().describe('Files relative to the project root'),
  target: z.string().optional().describe('File to write (generate), relative to the project root'),
};

const inputSchema = z.object(inputShape);

function ownDirectory(): string {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return __dirname;
  }
}

/** The worker script of the package: found next to the sources (src/tools), next to a built bundle, or from the package root. */
function workerScriptPath(): string {
  const here = ownDirectory();
  for (const root of [join(here, '..', '..'), join(here, '..')]) {
    const script = join(root, 'scripts', 'provider', 'provider-offload.cjs');
    if (existsSync(script)) return script;
  }
  throw new Error('offload worker not found: scripts/provider/provider-offload.cjs');
}

/** One request to the worker: JSON on its stdin, one JSON line on its stdout. */
function runWorker(request: Record<string, unknown>, cwd: string): Promise<WorkerAnswer> {
  return new Promise((done) => {
    let script: string;
    try {
      script = workerScriptPath();
    } catch (error) {
      done({ ok: false, error: (error as Error).message });
      return;
    }
    const child = spawn(process.execPath, [script], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    // The worker may exit before it reads its request; the write error is then reported by the answer, not by a crash.
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => child.kill('SIGKILL'), WORKER_WAIT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ ok: false, error: `offload worker cannot be started: ${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        done(JSON.parse(out.trim().split('\n').pop() ?? '') as WorkerAnswer);
      } catch {
        done({ ok: false, error: `offload worker gave no answer (exit ${code ?? 'by signal'})` });
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

async function offloadTask(args: unknown) {
  const parsed = inputSchema.safeParse(args);
  if (!parsed.success) return singleErrorBlock(`offload_task: invalid input: ${parsed.error.message}`);
  const input = parsed.data;
  let root: string;
  try {
    root = validateWorkingDirectory();
  } catch (error) {
    return singleErrorBlock(`offload_task: ${(error as Error).message}`);
  }
  const answer = await runWorker(
    { task: input.task, text: input.text ?? '', files: input.files ?? [], target: input.target ?? '' },
    root,
  );
  if (!answer.ok || answer.text === undefined || answer.usage === undefined) {
    // A call the provider answered is paid for, so its cost is reported with the error as well.
    const cost = answer.usage ? ` (worker: in ${answer.usage.input} / out ${answer.usage.output} tokens)` : '';
    return singleErrorBlock(`offload_task: ${answer.error ?? 'the offload worker gave no text'}${cost}`);
  }
  const framed = frameUntrusted(capToolText(answer.text, RESULT_BYTES), { tool: 'offload_task', source: input.task });
  // The host and the model are reported when the worker returns them (a built-in task, or OMC_OFFLOAD_PROFILE set).
  const sentTo = answer.host !== undefined && answer.model !== undefined ? `sent to: ${answer.host} (${answer.model})\n` : '';
  return {
    content: [{ type: 'text' as const, text: `${framed}\n${sentTo}worker: in ${answer.usage.input} / out ${answer.usage.output} tokens` }],
  };
}

export const offloadTools: ToolDef[] = [
  {
    name: 'offload_task',
    description: 'Runs a named offload task on a cheaper model. The worker reads the files, so their text stays out of the context; the answer and its cost come back. Built-in tasks: "summary" answers a question about the files; "log-digest" condenses a log, keeping names, numbers, paths and error lines as written. Tasks of offload.tasks in the profile add more, and replace a built-in one of the same name.',
    schema: inputShape,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    handler: offloadTask,
  },
];
