/**
 * The `jq` task of the tool worker: one jq run through jq-wasm. Imported by the worker entry only, so jq-wasm is bundled
 * into bridge/tool-worker.cjs and not into the MCP server. The inline build embeds the WebAssembly module, so the bundle
 * needs no separate jq.wasm file.
 */

import { raw } from 'jq-wasm/inline';

/** One jq run: the program, the input as JSON text, and the jq options that the callers set. */
export interface JqTaskPayload {
  filter: string;
  input: string;
  raw: boolean;
  compact: boolean;
  slurp: boolean;
  nullInput: boolean;
  /** jq --arg: name to string value. */
  args: Record<string, string>;
  /** jq --argjson: name to JSON text. */
  argjson: Record<string, string>;
}

/** What jq wrote, with jq's exit code (0 on success; 2 usage or input error, 3 compile error, 5 runtime error). */
export interface JqTaskResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * jq-wasm trims both ends of stdout. For `-r` that drops the spaces and blank lines at the ends of a string, and an empty
 * string prints nothing. Raw output is therefore framed by two marker characters that trim does not remove: the filter is
 * wrapped in a comma of three outputs, and the markers are cut off again here. JSON output has no whitespace at its ends,
 * so it only gets its final newline back.
 */
const RAW_FRAME = '\u0001';

function unframeRaw(stdout: string): string {
  const body = stdout.startsWith(`${RAW_FRAME}\n`) ? stdout.slice(RAW_FRAME.length + 1) : stdout;
  if (body.endsWith(RAW_FRAME)) return body.slice(0, -RAW_FRAME.length);
  // No closing marker: the run stopped early (a runtime error or halt), and its trimmed end gets one newline back.
  return body === '' ? '' : `${body}\n`;
}

export async function runJqTask(payload: JqTaskPayload): Promise<JqTaskResult> {
  const flags: string[] = [];
  if (payload.raw) flags.push('-r');
  if (payload.compact) flags.push('-c');
  if (payload.slurp) flags.push('-s');
  if (payload.nullInput) flags.push('-n');
  for (const [name, value] of Object.entries(payload.args)) flags.push('--arg', name, value);
  for (const [name, json] of Object.entries(payload.argjson)) flags.push('--argjson', name, json);
  if (!payload.raw) {
    const { stdout, stderr, exitCode } = await raw(payload.input, payload.filter, flags);
    return { stdout: stdout === '' ? '' : `${stdout}\n`, stderr, exitCode };
  }
  const framed = await raw(payload.input, `("\\u0001"), (${payload.filter}\n), ("\\u0001")`, flags);
  return { stdout: unframeRaw(framed.stdout), stderr: framed.stderr, exitCode: framed.exitCode };
}
