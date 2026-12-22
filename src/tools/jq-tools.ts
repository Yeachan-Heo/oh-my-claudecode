/**
 * jq_query: jq with the program built in, so no jq binary is needed. The filter runs in the tool worker (worker/jq-task.ts)
 * under a time limit. Registered in the opt-in group `jq` (OMC_ENABLE_TOOLS=jq, see opt-in-tools.ts). The idea (jq built
 * in, no executable) is from crush; the code here is our own.
 *
 * The same run serves `omc jq` (src/cli/commands/jq.ts): readJqFile and runJq are shared.
 */

import { readFileSync, statSync } from 'fs';
import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { runInWorker, ToolTaskTimeoutError } from './run-in-worker.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';
import type { JqTaskPayload, JqTaskResult } from './worker/jq-task.js';

export const JQ_DEFAULT_TIMEOUT_MS = 5000;
/** Largest file that jq reads (a file is read whole). */
export const JQ_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Largest tool text; a longer result is cut and says how many bytes were cut. */
export const JQ_OUTPUT_MAX_BYTES = 64 * 1024;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Reads a JSON file for jq. The file must be a regular file and its size is checked before it is read. */
export function readJqFile(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile()) {
    throw new Error(`not a regular file: ${path}`);
  }
  if (stat.size > JQ_MAX_FILE_BYTES) {
    throw new Error(`file is larger than ${JQ_MAX_FILE_BYTES} bytes: ${path}`);
  }
  return readFileSync(path, 'utf8');
}

/** One jq run in the tool worker. Rejects with ToolTaskTimeoutError when the time limit is reached. */
export async function runJq(payload: JqTaskPayload, timeoutMs: number): Promise<JqTaskResult> {
  return (await runInWorker('jq', payload, timeoutMs)) as JqTaskResult;
}

/**
 * The text a tool returns for jq output or an error. It is capped to JQ_OUTPUT_MAX_BYTES. Text that comes from a project
 * file is also framed as untrusted data; the frame counts in the cap.
 */
function jqToolText(text: string, fromFile: boolean): string {
  if (!fromFile) return capToolText(text, JQ_OUTPUT_MAX_BYTES);
  const meta = { tool: 'jq_query', source: 'file' };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, JQ_OUTPUT_MAX_BYTES - overhead), meta);
}

const jqQueryShape = {
  filter: z.string().min(1).describe('The jq program, for example .a | map(. * 2)'),
  input: z.string().optional().describe('The JSON text to filter. Give input or file, not both.'),
  file: z.string().optional().describe('A JSON file inside the project to filter instead of input (at most 10 MB)'),
  raw: z.boolean().optional().describe('Print strings without quotes (jq -r)'),
  compact: z.boolean().optional().describe('Print compact JSON (jq -c)'),
  slurp: z.boolean().optional().describe('Read all inputs into one array (jq -s)'),
  args: z.record(z.string(), z.string()).optional().describe('Named string variables: {"name": "value"} (jq --arg)'),
  argjson: z.record(z.string(), z.unknown()).optional().describe('Named JSON variables: {"name": value} (jq --argjson)'),
  timeoutMs: z.number().int().min(100).max(60000).optional().describe('Time limit in ms; the run is stopped after it (default 5000)'),
};
const jqQueryArgs = z.object(jqQueryShape);

const jqQueryTool: ToolDef = {
  name: 'jq_query',
  description:
    'Run a jq filter on JSON text or on a JSON file of this project, with jq built in (no jq program is needed). ' +
    'Parameters: filter (the jq program); input (JSON text) or file (a path inside the project, at most 10 MB); ' +
    'raw (jq -r), compact (jq -c), slurp (jq -s); args ({name: string}, jq --arg); argjson ({name: JSON value}, jq --argjson); ' +
    'timeoutMs (default 5000; a run past it is stopped). The output is capped at 64 KB. ' +
    'Examples: filter ".a | map(. * 2)" on input [1,2,3] gives [2,4,6]; filter ".name" with raw on input {"name":"x"} gives x; ' +
    'filter "$n" with argjson {"n":7} and input "null" gives 7. ' +
    'For a jq pipeline in Bash, use omc jq instead.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  schema: jqQueryShape,
  handler: async (args) => {
    const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
    const parsed = jqQueryArgs.safeParse(args ?? {});
    if (!parsed.success) {
      return fail(
        `jq_query: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`,
      );
    }
    const p = parsed.data;
    if ((p.input === undefined) === (p.file === undefined)) {
      return fail('jq_query: give exactly one of input (JSON text) or file (a path inside the project).');
    }
    const fromFile = p.file !== undefined;
    const timeoutMs = p.timeoutMs ?? JQ_DEFAULT_TIMEOUT_MS;

    let input: string;
    try {
      input = fromFile ? readJqFile(resolveToolFile(p.file as string, { insideProject: true })) : (p.input as string);
    } catch (error) {
      return fail(`jq_query: ${errorMessage(error)}`);
    }

    let result: JqTaskResult;
    try {
      result = await runJq(
        {
          filter: p.filter,
          input,
          raw: p.raw ?? false,
          compact: p.compact ?? false,
          slurp: p.slurp ?? false,
          nullInput: false,
          args: p.args ?? {},
          argjson: Object.fromEntries(
            Object.entries(p.argjson ?? {}).map(([name, value]) => [name, JSON.stringify(value) ?? 'null']),
          ),
        },
        timeoutMs,
      );
    } catch (error) {
      if (error instanceof ToolTaskTimeoutError) {
        return fail(`jq_query stopped: the time limit of ${timeoutMs} ms was reached.`);
      }
      return fail(`jq_query: ${errorMessage(error)}`);
    }

    if (result.exitCode !== 0) {
      return fail(jqToolText(result.stderr || `jq exited with code ${result.exitCode}.`, fromFile));
    }
    return { content: [{ type: 'text' as const, text: jqToolText(result.stdout.replace(/\n$/, ''), fromFile) }] };
  },
};

/** The jq tools of the opt-in group `jq`. */
export const jqTools: ToolDef[] = [jqQueryTool];
