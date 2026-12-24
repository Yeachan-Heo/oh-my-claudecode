/**
 * `omc doctor grep-context`: the state of the grep context hook on this machine. It reports the two switches,
 * whether ast-grep loads in this process, whether the CodeGraph binary runs, the age of its index, and the
 * status of the last search the hook handled (last.json in the temporary directory). It sends nothing and
 * changes no file.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AST_GREP_INSTALL_COMMAND, astGrepStatus } from '../../features/enclosing-symbol/index.js';
import { codegraphExecutable, runCodegraphCli } from '../../tools/codegraph-tools.js';

const CODEGRAPH_PROBE_TIMEOUT_MS = 5000;
// The doctor waits longer for npm root -g than the hook does (1 s), and its not-installed line says where it looked.
const NPM_ROOT_DOCTOR_MS = 5000;

export interface GrepContextReport {
  switches: { context: boolean; graph: boolean };
  astGrep: { available: boolean; reason: string | null; notInstalled: boolean; searched: string };
  codegraph: { found: boolean; reason: string | null };
  /** Minutes since the index was last written, or null when the project has no index. */
  indexAgeMinutes: number | null;
  last: { status: string; tool: string | null; at: string | null } | null;
}

function switchOn(name: string): boolean {
  return (process.env[name] ?? '').trim() === '1';
}

function indexAgeMinutes(cwd: string): number | null {
  const dir = join(cwd, '.codegraph');
  try {
    let newest = statSync(dir).mtimeMs;
    for (const entry of readdirSync(dir)) newest = Math.max(newest, statSync(join(dir, entry)).mtimeMs);
    return Math.round((Date.now() - newest) / 60_000);
  } catch {
    return null;
  }
}

/** The CodeGraph binary runs when it starts; any exit code counts, because the probe passes no real command. */
async function codegraphState(): Promise<GrepContextReport['codegraph']> {
  try {
    await runCodegraphCli(codegraphExecutable(), ['--version'], tmpdir(), CODEGRAPH_PROBE_TIMEOUT_MS);
    return { found: true, reason: null };
  } catch (error) {
    return { found: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function lastStatus(): GrepContextReport['last'] {
  const file = join(tmpdir(), `omc-grep-context-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`, 'last.json');
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { status?: unknown; tool?: unknown; at?: unknown };
    if (typeof parsed.status !== 'string') return null;
    return {
      status: parsed.status,
      tool: typeof parsed.tool === 'string' ? parsed.tool : null,
      at: typeof parsed.at === 'string' ? parsed.at : null,
    };
  } catch {
    return null;
  }
}

async function buildReport(cwd: string): Promise<GrepContextReport> {
  const ast = astGrepStatus({ npmTimeoutMs: NPM_ROOT_DOCTOR_MS });
  return {
    switches: { context: switchOn('OMC_GREP_CONTEXT'), graph: switchOn('OMC_GREP_GRAPH') },
    astGrep: ast.available
      ? { available: true, reason: null, notInstalled: false, searched: '' }
      : { available: false, reason: ast.reason, notInstalled: ast.notInstalled, searched: ast.searched },
    codegraph: await codegraphState(),
    indexAgeMinutes: indexAgeMinutes(cwd),
    last: lastStatus(),
  };
}

/** One line: the package is not installed (with the install command), or it is there and does not load. */
function astGrepLine(ast: GrepContextReport['astGrep']): string {
  if (ast.notInstalled) return `ast-grep: @ast-grep/napi is not installed (${ast.searched}). Install it with: ${AST_GREP_INSTALL_COMMAND}`;
  return `ast-grep: @ast-grep/napi does not load (${ast.reason})`;
}

function textOf(report: GrepContextReport): string {
  const lines = [
    `OMC_GREP_CONTEXT: ${report.switches.context ? 'on' : 'off'}`,
    `OMC_GREP_GRAPH: ${report.switches.graph ? 'on' : 'off'}`,
    report.astGrep.available ? 'ast-grep: available' : astGrepLine(report.astGrep),
    report.codegraph.found ? 'codegraph: found' : `codegraph: not found (${report.codegraph.reason})`,
    report.indexAgeMinutes === null
      ? 'codegraph index: none for this project'
      : `codegraph index: ${report.indexAgeMinutes} min old`,
  ];
  if (report.last === null) {
    lines.push('last: none');
  } else {
    const at = report.last.at ? ` (at ${report.last.at})` : '';
    lines.push(`last: ${report.last.status}${at}`);
  }
  return lines.join('\n');
}

/** Prints the report and returns the exit code (0: the report was produced). */
export async function doctorGrepContextCommand(options: { json: boolean }): Promise<number> {
  const report = await buildReport(process.cwd());
  console.log(options.json ? JSON.stringify(report, null, 2) : textOf(report));
  return 0;
}
