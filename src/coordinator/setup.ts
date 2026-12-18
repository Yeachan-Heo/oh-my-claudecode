import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHostAgents } from './agents.js';
import { CoordinatorError } from './envelope.js';
import { backupsDir } from './paths.js';
import { spawnSync } from 'node:child_process';
import { startSession, stopSession } from './start.js';
import { waitTurn } from './turns.js';

/**
 * `omc session-coordinator setup` and its --check and --smoke. Registration is printed, not written, for Claude (the
 * MCP registry of OMC would copy the entry into ~/.claude.json, so the coordinator stays out of it). For Codex the table
 * goes to stdout by default; with write it replaces the block between the coordinator's own markers in config.toml.
 */

export const CODEX_BEGIN = '# BEGIN OMC SESSION COORDINATOR';
export const CODEX_END = '# END OMC SESSION COORDINATOR';
const MIN_HOST_VERSION = [2, 1, 257];

export interface SetupOptions {
  client: 'codex' | 'claude';
  write?: boolean;
  check?: boolean;
  smoke?: boolean;
}

export interface SetupResult {
  exitCode: number;
  lines: string[];
}

/** The absolute bundle path: bridge/session-coordinator-mcp.cjs in the package this module belongs to. */
export function bundlePath(fromDir: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = resolve(fromDir);
  for (let depth = 0; depth < 5; depth++) {
    const candidate = join(dir, 'bridge', 'session-coordinator-mcp.cjs');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(resolve(fromDir), '..', '..', 'bridge', 'session-coordinator-mcp.cjs');
}

function codexConfigPath(): string {
  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  return join(codexHome, 'config.toml');
}

function codexTable(node: string, bundle: string): string {
  return [
    '[mcp_servers.omc_coordinator]',
    `command = ${JSON.stringify(node)}`,
    `args = [${JSON.stringify(bundle)}]`,
    '',
  ].join('\n');
}

/** Replaces the block between the coordinator markers, or appends it. Atomic, with a copy of the old file. */
function writeCodexBlock(path: string, table: string): void {
  const block = `${CODEX_BEGIN}\n${table}${CODEX_END}\n`;
  const old = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const start = old.indexOf(CODEX_BEGIN);
  const end = start === -1 ? -1 : old.indexOf(CODEX_END, start);
  const next = start !== -1 && end !== -1
    ? `${old.slice(0, start)}${block}${old.slice(end + CODEX_END.length).replace(/^\n/, '')}`
    : `${old.endsWith('\n') || old === '' ? old : `${old}\n`}${old === '' ? '' : '\n'}${block}`;
  mkdirSync(dirname(path), { recursive: true });
  if (old !== '') {
    mkdirSync(backupsDir(), { recursive: true, mode: 0o700 });
    copyFileSync(path, join(backupsDir(), `config-${Date.now()}.toml`));
  }
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, next, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, path);
}

/** Reads `claude --version` and checks the host has `claude agents --json` and a new enough version for background resume. */
function checkHost(starter: string, env: NodeJS.ProcessEnv): string[] {
  const lines: string[] = [];
  const version = spawnSync(starter, ['--version'], { encoding: 'utf8', timeout: 10_000, env });
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(`${version.stdout ?? ''}`);
  if (!match) throw new CoordinatorError('host_missing', `${starter} --version printed no version`);
  const found = [Number(match[1]), Number(match[2]), Number(match[3])];
  const newEnough = found[0] !== MIN_HOST_VERSION[0] ? found[0] > MIN_HOST_VERSION[0]
    : found[1] !== MIN_HOST_VERSION[1] ? found[1] > MIN_HOST_VERSION[1] : found[2] >= MIN_HOST_VERSION[2];
  lines.push(`host version ${found.join('.')}: ${newEnough ? 'ok' : `background resume needs ${MIN_HOST_VERSION.join('.')} or later`}`);
  if (!newEnough) throw new CoordinatorError('host_too_old', lines[lines.length - 1]);
  readHostAgents(starter, env);
  lines.push('claude agents --json: ok');
  return lines;
}

/** Starts a session, waits for one turn, stops it. Uses the configured starter (a fake in tests, claude otherwise). */
async function smoke(starter: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const cwd = process.cwd();
  const started = await startSession({ cwd, prompt: 'Reply with the single word ok.', name: 'omc-smoke' }, env);
  const waited = await waitTurn({ session: started.key }, env, 0, 600_000);
  const stopped = stopSession(started.key, env);
  return [`smoke: started ${started.id}`, `smoke: turn ${JSON.stringify(waited)}`, `smoke: stopped ${stopped.id}`];
}

export async function runSetup(options: SetupOptions, env: NodeJS.ProcessEnv = process.env): Promise<SetupResult> {
  const starter = env.OMC_JEV_SESSION_STARTER?.trim() || 'claude';
  const node = process.execPath;
  const bundle = bundlePath();
  const lines: string[] = [];
  try {
    if (options.check) {
      lines.push(...checkHost(starter, env));
      return { exitCode: 0, lines };
    }
    if (options.smoke) {
      lines.push(...checkHost(starter, env));
      lines.push(...(await smoke(starter, env)));
      return { exitCode: 0, lines };
    }
    if (options.client === 'claude') {
      lines.push(`claude mcp add --scope user omc_coordinator -- ${node} ${bundle}`);
      return { exitCode: 0, lines };
    }
    const table = codexTable(node, bundle);
    if (options.write) {
      writeCodexBlock(codexConfigPath(), table);
      lines.push(`wrote the table to ${codexConfigPath()}`);
    } else {
      lines.push(table.trimEnd());
    }
    return { exitCode: 0, lines };
  } catch (error) {
    if (error instanceof CoordinatorError) return { exitCode: 1, lines: [...lines, `${error.code}: ${error.message}`] };
    throw error;
  }
}
