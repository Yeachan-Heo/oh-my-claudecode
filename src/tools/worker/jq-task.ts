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
 * Turns the JSON output of a run into the output of `-r`. jq prints a top-level string in `-r` as its text, and in JSON
 * as one quoted line. Only a top-level string starts a line with a quote in column zero: nested values are indented and
 * containers close with a bracket. Such a line is replaced by the text that JSON.parse gives it, and every other line
 * is kept as jq printed it. Lines are split on newline only, because a newline inside a string is always escaped.
 */
function rawText(json: string): string {
  return json
    .split('\n')
    .map((line) => (line.startsWith('"') ? (JSON.parse(line) as string) : line))
    .join('\n');
}

export async function runJqTask(payload: JqTaskPayload): Promise<JqTaskResult> {
  const flags: string[] = [];
  if (payload.compact) flags.push('-c');
  if (payload.slurp) flags.push('-s');
  if (payload.nullInput) flags.push('-n');
  for (const [name, value] of Object.entries(payload.args)) flags.push('--arg', name, value);
  for (const [name, json] of Object.entries(payload.argjson)) flags.push('--argjson', name, json);
  // The filter runs unchanged, without -r: jq-wasm trims both ends of stdout, and a JSON run keeps the quotes of a
  // string at its ends, so the spaces and blank lines of the text survive. The final newline is added back here.
  const { stdout, stderr, exitCode } = await raw(payload.input, payload.filter, flags);
  const json = stdout === '' ? '' : `${stdout}\n`;
  return { stdout: payload.raw ? rawText(json) : json, stderr, exitCode };
}
