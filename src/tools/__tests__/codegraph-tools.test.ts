/**
 * The codegraph tool: the CLI arguments per operation, the input checks that run before the CLI, the rendering of the
 * CLI output inside the untrusted frame, the index and binary advice, the output cap and the time limit. The CLI is a
 * fake executable that records its arguments, so no real index is needed.
 */
import { spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAllTools } from '../../mcp/tool-registry.js';
import { bindCodegraphTool, codegraphTool, killActiveCodegraphChildren, runCodegraphCli } from '../codegraph-tools.js';
import { shortenSessionId } from '../python-repl/paths.js';

let projectRoot = '';
let gitProbeEnv: string | undefined;

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual('../../lib/worktree-paths.js');
  return {
    ...actual,
    validateWorkingDirectory: vi.fn(() => projectRoot),
    getGitTopLevel: vi.fn(() => {
      gitProbeEnv = process.env.NoDefaultCurrentDirectoryInExePath;
      return projectRoot;
    }),
  };
});

const POSIX = process.platform !== 'win32';
const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

let dir: string;
let savedBin: string | undefined;
let savedPath: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-codegraph-tools-'));
  projectRoot = join(dir, 'project');
  gitProbeEnv = undefined;
  mkdirSync(projectRoot);
  savedBin = process.env.OMC_CODEGRAPH_BIN;
  savedPath = process.env.PATH;
  delete process.env.OMC_CODEGRAPH_BIN;
});

afterEach(() => {
  killActiveCodegraphChildren();
  if (savedBin === undefined) delete process.env.OMC_CODEGRAPH_BIN;
  else process.env.OMC_CODEGRAPH_BIN = savedBin;
  process.env.PATH = savedPath;
  rmSync(dir, { recursive: true, force: true });
});

function run(args: Record<string, unknown>) {
  return codegraphTool.handler(args) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

/** A fake CLI: records its arguments as a JSON array in argv.json, then prints stdout/stderr and exits with code. */
function fakeCli(options: { stdout?: string; stderr?: string; code?: number; sleepMs?: number } = {}): string {
  const file = join(dir, 'codegraph-fake');
  const argvFile = join(dir, 'argv.json');
  writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
const finish = () => {
  process.stdout.write(${JSON.stringify(options.stdout ?? '')});
  process.stderr.write(${JSON.stringify(options.stderr ?? '')});
  process.exitCode = ${options.code ?? 0};
};
if (${options.sleepMs ?? 0} > 0) setTimeout(finish, ${options.sleepMs ?? 0}); else finish();
`,
  );
  chmodSync(file, 0o755);
  process.env.OMC_CODEGRAPH_BIN = file;
  return argvFile;
}

/**
 * A launcher CLI: it spawns a SIGTERM-ignoring descendant and then waits, like a wrapper that does not replace itself
 * with the CLI. Killing only the launcher leaves the descendant behind.
 */
function launcherCli(label: string): { file: string; launcherPidFile: string; descendantPidFile: string } {
  const file = join(dir, `launcher-${label}`);
  const launcherPidFile = join(dir, `launcher-${label}.launcher.pid`);
  const descendantPidFile = join(dir, `launcher-${label}.descendant.pid`);
  writeFileSync(
    file,
    `#!/usr/bin/env node
const { spawn } = require('child_process');
const fs = require('fs');
const descendant = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(launcherPidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(descendant.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
  );
  chmodSync(file, 0o755);
  return { file, launcherPidFile, descendantPidFile };
}

/** A launcher that exits at once, leaving the CLI it spawned to run on its own. */
function earlyExitLauncherCli(label: string): { file: string; descendantPidFile: string } {
  const file = join(dir, `early-launcher-${label}`);
  const descendantPidFile = join(dir, `early-launcher-${label}.descendant.pid`);
  writeFileSync(
    file,
    `#!/usr/bin/env node
const { spawn } = require('child_process');
const fs = require('fs');
const descendant = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(descendant.pid));
process.exit(0);
`,
  );
  chmodSync(file, 0o755);
  return { file, descendantPidFile };
}

function calledWith(argvFile: string): string[] | undefined {
  return existsSync(argvFile) ? (JSON.parse(readFileSync(argvFile, 'utf8')) as string[]) : undefined;
}

/** True while the process exists and is not a zombie (signal 0 still succeeds for a zombie on Linux). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch {
    return true;
  }
}

describe('codegraph tool registration', () => {
  it('is read-only', () => {
    expect(codegraphTool.annotations).toEqual({ readOnlyHint: true });
  });

  it('is off unless OMC_ENABLE_TOOLS names codegraph, and hidden when OMC_DISABLE_TOOLS names it too', () => {
    const names = (env: Record<string, string>) => buildAllTools(env).map((tool) => tool.name);
    expect(names({})).not.toContain('codegraph');
    expect(names({ OMC_ENABLE_TOOLS: 'codegraph' })).toContain('codegraph');
    expect(names({ OMC_ENABLE_TOOLS: 'codegraph', OMC_DISABLE_TOOLS: 'codegraph' })).not.toContain('codegraph');
  });

  it('has the operations of the CLI in its schema', () => {
    const op = codegraphTool.schema.op as { options: string[] };
    expect(op.options).toEqual(['explore', 'search', 'callers', 'callees', 'impact', 'status']);
  });
});

describe('codegraph input checks run before the CLI', () => {
  it('refuses search with a limit above 100 and never calls the CLI', async () => {
    const argvFile = fakeCli();
    const result = await run({ op: 'search', target: 'x', limit: 500 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid input');
    expect(calledWith(argvFile)).toBeUndefined();
  });

  it('refuses impact without a target', async () => {
    const result = await run({ op: 'impact' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('target');
  });

  it('refuses an operation outside the list and never calls the CLI', async () => {
    const argvFile = fakeCli();
    const result = await run({ op: 'delete', target: 'x' });
    expect(result.isError).toBe(true);
    expect(calledWith(argvFile)).toBeUndefined();
  });

  it('refuses a target that starts with a dash, so it cannot be read as a CLI option, and never calls the CLI', async () => {
    const argvFile = fakeCli();
    const result = await run({ op: 'callers', target: '--path=/etc' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('cannot start with "-"');
    expect(calledWith(argvFile)).toBeUndefined();
  });

  it('refuses a relative OMC_CODEGRAPH_BIN', async () => {
    process.env.OMC_CODEGRAPH_BIN = 'bin/codegraph';
    const result = await run({ op: 'status' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('OMC_CODEGRAPH_BIN');
  });

  it('refuses a .cmd shim as OMC_CODEGRAPH_BIN on Windows, where it cannot be started without a shell', async () => {
    const shim = join(dir, 'codegraph.cmd');
    writeFileSync(shim, '@echo off\r\n');
    process.env.OMC_CODEGRAPH_BIN = shim;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const result = await run({ op: 'status' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('native codegraph.exe');
    } finally {
      Object.defineProperty(process, 'platform', platform!);
    }
  });

  it('refuses an OMC_CODEGRAPH_BIN that is a missing file', async () => {
    process.env.OMC_CODEGRAPH_BIN = join(dir, 'no-such-codegraph');
    const result = await run({ op: 'status' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('OMC_CODEGRAPH_BIN');
  });
});

describe.skipIf(!POSIX)('codegraph CLI calls', () => {
  it('runs callers with the CLI arguments and frames the rendered answer as untrusted data', async () => {
    const argvFile = fakeCli({
      stdout: JSON.stringify({ symbol: 'foo', callers: [{ name: 'bar', kind: 'function', file: 'a.ts', line: 3 }] }),
    });
    const result = await run({ op: 'callers', target: 'foo' });
    expect(calledWith(argvFile)).toEqual(['callers', 'foo', '--json', '--path', projectRoot]);
    expect(result.isError).toBeUndefined();
    const text = result.content[0].text;
    const start = text.indexOf('--- UNTRUSTED CLI RESPONSE (codegraph:callers) ---');
    const end = text.indexOf('--- END UNTRUSTED CLI RESPONSE ---');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(text.indexOf('caller(s) of')).toBeGreaterThan(start);
    expect(text.indexOf('bar')).toBeGreaterThan(start);
    expect(text.indexOf('bar')).toBeLessThan(end);
  });

  it('passes the default search limit of 10', async () => {
    const argvFile = fakeCli({ stdout: '[]' });
    await run({ op: 'search', target: 'needle' });
    expect(calledWith(argvFile)).toEqual(['query', 'needle', '--json', '--limit', '10', '--path', projectRoot]);
  });

  it('passes a target with shell metacharacters as one argument and runs no shell', async () => {
    const marker = join(projectRoot, 'marker');
    writeFileSync(marker, 'keep');
    const argvFile = fakeCli({ stdout: JSON.stringify({ symbol: 'x', callers: [] }) });
    const result = await run({ op: 'callers', target: 'a; rm -rf .' });
    expect(calledWith(argvFile)?.[1]).toBe('a; rm -rf .');
    expect(result.isError).toBeUndefined();
    expect(existsSync(marker)).toBe(true);
  });

  it('does not call the CLI when the input is refused', async () => {
    const argvFile = fakeCli({ stdout: '{}' });
    const result = await run({ op: 'impact' });
    expect(result.isError).toBe(true);
    expect(calledWith(argvFile)).toBeUndefined();
  });

  it('tells the user to run codegraph init when the CLI reports a missing index', async () => {
    fakeCli({ code: 1, stderr: 'project not initialized' });
    const result = await run({ op: 'status' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('codegraph init');
  });

  it('returns plain CLI text, such as a symbol that does not exist, as the answer inside the untrusted frame', async () => {
    fakeCli({ stdout: 'Symbol "typoName" not found. Did you mean: typoname?\n' });
    const result = await run({ op: 'callers', target: 'typoName' });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Did you mean: typoname?');
    expect(result.content[0].text).toContain('--- UNTRUSTED CLI RESPONSE (codegraph:callers) ---');
  });

  it('says when callers are cut by the CLI limit, using total and truncated', async () => {
    const callers = Array.from({ length: 20 }, (_, i) => ({ name: `c${i}`, kind: 'function', filePath: 'a.ts', startLine: i + 1 }));
    fakeCli({ stdout: JSON.stringify({ symbol: 'helper', total: 150, truncated: true, callers }) });
    const result = await run({ op: 'callers', target: 'helper' });
    expect(result.content[0].text).toContain('20 of 150 caller(s) of "helper"');
    expect(result.content[0].text).toContain('cut');
  });

  it('warns that the index is behind when a file in the answer changed on disk after the last index', async () => {
    fakeCli({
      stdout: JSON.stringify({
        symbol: 'helper',
        callers: [{ name: 'a', kind: 'function', filePath: 'a.ts', startLine: 12 }],
        changedOnDisk: ['a.ts'],
      }),
    });
    const result = await run({ op: 'callers', target: 'helper' });
    expect(result.content[0].text).toContain('These files changed after the last index, so lines may be off');
    expect(result.content[0].text).toContain('a.ts');
    expect(result.content[0].text).toContain('codegraph sync');
  });

  it('suggests a larger limit only while the limit is below 100', async () => {
    const callers = Array.from({ length: 20 }, (_, i) => ({ name: `c${i}`, kind: 'function', filePath: 'a.ts', startLine: i + 1 }));
    const stdout = JSON.stringify({ symbol: 'helper', total: 150, truncated: true, callers });
    fakeCli({ stdout });
    const below = await run({ op: 'callers', target: 'helper', limit: 20 });
    expect(below.content[0].text).toContain('pass a larger limit (max 100)');
    fakeCli({ stdout });
    const atMax = await run({ op: 'callers', target: 'helper', limit: 100 });
    expect(atMax.content[0].text).toContain('cut');
    expect(atMax.content[0].text).not.toContain('pass a larger limit');
  });

  it('reports a CLI error that names the index file as the CLI error, not as a missing index', async () => {
    fakeCli({ code: 1, stderr: 'SQLITE_BUSY: database is locked (.codegraph/codegraph.db)' });
    const result = await run({ op: 'callers', target: 'foo' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('database is locked');
    expect(result.content[0].text).not.toContain('codegraph init');
  });

  it('reports an empty answer as no output', async () => {
    fakeCli({ stdout: '' });
    const result = await run({ op: 'callers', target: 'foo' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('returned no output');
  });

  it('reports a search answer that is not a list of symbols', async () => {
    fakeCli({ stdout: JSON.stringify({ node: { name: 'foo' } }) });
    const result = await run({ op: 'search', target: 'foo' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('search returned no list of symbols');
  });

  it('reports a callers answer that has no callers list', async () => {
    fakeCli({ stdout: JSON.stringify({ symbol: 'foo' }) });
    const result = await run({ op: 'callers', target: 'foo' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('has no list "callers"');
  });

  it('reports a null answer as no object', async () => {
    fakeCli({ stdout: 'null' });
    const result = await run({ op: 'callees', target: 'foo' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('returned no object');
  });

  it('reports a scalar answer as no object', async () => {
    fakeCli({ stdout: '42' });
    const result = await run({ op: 'status' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('returned no object');
  });

  it('passes the requested limit to callers and callees', async () => {
    const argvFile = fakeCli({ stdout: JSON.stringify({ symbol: 'foo', callers: [] }) });
    await run({ op: 'callers', target: 'foo', limit: 5 });
    expect(calledWith(argvFile)).toEqual(['callers', 'foo', '--json', '--limit', '5', '--path', projectRoot]);
  });

  it('renders callees with the real field names', async () => {
    fakeCli({
      stdout: JSON.stringify({ symbol: 'foo', callees: [{ name: 'baz', kind: 'function', filePath: 'b.ts', startLine: 2 }] }),
    });
    const result = await run({ op: 'callees', target: 'foo' });
    expect(result.content[0].text).toContain('1 callee(s) of "foo":');
    expect(result.content[0].text).toContain('baz (function), b.ts:2');
  });

  it('renders search hits with the real node shape', async () => {
    fakeCli({
      stdout: JSON.stringify([
        { node: { name: 'foo', kind: 'function', signature: '() => void', isExported: true, filePath: 'a.ts', startLine: 1 } },
      ]),
    });
    const result = await run({ op: 'search', target: 'foo' });
    expect(result.content[0].text).toContain('foo (function) () => void [exported], a.ts:1');
  });

  it('renders impact with the real field names and says when the CLI stopped at its budget', async () => {
    fakeCli({
      stdout: JSON.stringify({
        symbol: 'foo',
        depth: 2,
        nodeCount: 3,
        edgeCount: 2,
        truncated: true,
        affected: [{ name: 'bar', kind: 'function', filePath: 'a.ts', startLine: 7 }],
      }),
    });
    const result = await run({ op: 'impact', target: 'foo' });
    expect(result.content[0].text).toContain('Impact of changing "foo" (depth 2): 3 node(s), 2 edge(s) affected.');
    expect(result.content[0].text).toContain('bar (function), a.ts:7');
    expect(result.content[0].text).toContain('truncated');
  });

  it('renders the not-initialized status', async () => {
    fakeCli({ stdout: JSON.stringify({ initialized: false, projectPath: '/p' }) });
    const result = await run({ op: 'status' });
    expect(result.content[0].text).toContain('CodeGraph is not initialized for /p');
  });

  it('returns the explore text as it is, inside the untrusted frame', async () => {
    const argvFile = fakeCli({ stdout: 'context for the query\n' });
    const result = await run({ op: 'explore', target: 'how is auth checked', maxFiles: 4 });
    expect(calledWith(argvFile)).toEqual(['explore', 'how is auth checked', '--path', projectRoot, '--max-files', '4']);
    expect(result.content[0].text).toContain('context for the query');
    expect(result.content[0].text).toContain('--- UNTRUSTED CLI RESPONSE (codegraph:explore) ---');
  });

  it('renders the status of an index', async () => {
    const argvFile = fakeCli({
      stdout: JSON.stringify({ initialized: true, projectPath: '/p', fileCount: 3, nodeCount: 4, edgeCount: 5 }),
    });
    const result = await run({ op: 'status' });
    expect(calledWith(argvFile)).toEqual(['status', projectRoot, '--json']);
    expect(result.content[0].text).toContain('files: 3, nodes: 4, edges: 5');
  });

  it('shows pending sync counts only while the index is behind', async () => {
    fakeCli({
      stdout: JSON.stringify({
        initialized: true,
        projectPath: '/p',
        fileCount: 3,
        nodeCount: 4,
        edgeCount: 5,
        pendingChanges: { added: 1, modified: 2, removed: 3 },
      }),
    });
    const behind = await run({ op: 'status' });
    expect(behind.content[0].text).toContain('pending sync: +1 ~2 -3');

    fakeCli({
      stdout: JSON.stringify({
        initialized: true,
        projectPath: '/p',
        fileCount: 3,
        nodeCount: 4,
        edgeCount: 5,
        pendingChanges: { added: 0, modified: 0, removed: 0 },
      }),
    });
    const current = await run({ op: 'status' });
    expect(current.content[0].text).not.toContain('pending sync');
  });

  it('caps the answer, frame included, to 24 KB', async () => {
    fakeCli({ stdout: 'x'.repeat(100 * 1024) });
    const result = await run({ op: 'explore', target: 'large' });
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(24 * 1024);
    expect(result.content[0].text).toContain('bytes cut');
  });

  it('reports an error with install advice when the CLI cannot be found', async () => {
    process.env.PATH = dir;
    const result = await run({ op: 'status' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('npm i -g @colbymchenry/codegraph');
  });

  it('kills the descendants of a launcher at the deadline, not only the launcher', async () => {
    if (!POSIX) return;
    const { file, descendantPidFile } = launcherCli('deadline');
    await expect(runCodegraphCli(file, [], dir, 300)).rejects.toThrow(/timed out/);
    const pid = Number(readFileSync(descendantPidFile, 'utf8'));
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
  });

  it('kills the descendants of a launcher on MCP shutdown', async () => {
    if (!POSIX) return;
    const { file, descendantPidFile } = launcherCli('shutdown');
    const running = runCodegraphCli(file, [], dir);
    await vi.waitFor(() => expect(existsSync(descendantPidFile)).toBe(true));
    killActiveCodegraphChildren();
    await running;
    const pid = Number(readFileSync(descendantPidFile, 'utf8'));
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
  });

  it('kills the descendants of a launcher that exits before them', async () => {
    if (!POSIX) return;
    const { file, descendantPidFile } = earlyExitLauncherCli('early');
    const result = await runCodegraphCli(file, [], dir);
    expect(result.code).toBe(0);
    const pid = Number(readFileSync(descendantPidFile, 'utf8'));
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
  });

  it('kills a running query through the Windows taskkill branch and its startup-error fallback', async () => {
    const pidFile = join(dir, 'win-branch.pid');
    const file = join(dir, 'win-branch-cli');
    writeFileSync(
      file,
      `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
    );
    chmodSync(file, 0o755);
    const running = runCodegraphCli(file, [], dir);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    // On Windows taskkill ends the tree; elsewhere taskkill is missing and the startup-error fallback kills the child.
    killActiveCodegraphChildren('win32');
    await running;
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
  });

  it('kills a running query when the in-process SDK host calls process.exit()', async () => {
    if (!POSIX) return;
    const { file, launcherPidFile, descendantPidFile } = launcherCli('sdk-exit');
    const script = `
      import { existsSync } from 'node:fs';
      import { runCodegraphCli } from './src/tools/codegraph-tools.ts';
      runCodegraphCli(${JSON.stringify(file)}, [], ${JSON.stringify(dir)}).catch(() => {});
      const started = Date.now();
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(descendantPidFile)})) {
          clearInterval(timer);
          process.exit(0);
        }
        if (Date.now() - started > 10000) process.exit(2);
      }, 20);
    `;
    const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: PROJECT_ROOT,
      stdio: 'ignore',
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      host.on('error', reject);
      host.on('exit', (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    const launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
    const descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));
    try {
      await vi.waitFor(() => expect(processAlive(descendantPid)).toBe(false), { timeout: 3000 });
    } finally {
      for (const pid of [launcherPid, descendantPid]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone when cleanup works.
        }
      }
    }
  });

  it('kills an active query before stalled Python cleanup when the standalone MCP server shuts down', async () => {
    if (!POSIX) return;
    const runtimeRoot = join(dir, 'runtime');
    mkdirSync(runtimeRoot, { mode: 0o700 });
    chmodSync(runtimeRoot, 0o700);
    const { file, launcherPidFile, descendantPidFile } = launcherCli('standalone-shutdown');
    const sessionId = 'codegraph-shutdown-session';
    const bridgeMetaPath = join(runtimeRoot, 'omc', shortenSessionId(sessionId), 'bridge_meta.json');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          OMC_ENABLE_TOOLS: 'codegraph',
          OMC_DISABLE_TOOLS: '',
          OMC_TASK_LIST: '',
          OMC_CODEGRAPH_BIN: file,
          XDG_RUNTIME_DIR: runtimeRoot,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    let serverExitCode: number | null | undefined;
    child.on('exit', (code) => {
      serverExitCode = code;
    });
    const pending = new Map<number, (message: unknown) => void>();
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line) continue;
        let message: { id?: number };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message.id === 'number') {
          const resolve = pending.get(message.id);
          pending.delete(message.id);
          resolve?.(message);
        }
      }
    });
    const request = (id: number, method: string, params: unknown) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timed out waiting for ${method}; stderr: ${stderr}`));
        }, 20_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    let bridgePid: number | undefined;
    let launcherPid: number | undefined;
    let descendantPid: number | undefined;
    try {
      const initialized = await request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'codegraph-shutdown-test', version: '1.0.0' },
      });
      expect(initialized.error).toBeUndefined();
      child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const python = await request(2, 'tools/call', {
        name: 'python_repl',
        arguments: { action: 'execute', researchSessionID: sessionId, code: 'print(1)' },
      });
      expect(python.error).toBeUndefined();
      expect(python.result?.isError).not.toBe(true);
      await vi.waitFor(() => expect(existsSync(bridgeMetaPath)).toBe(true), { timeout: 5000 });
      bridgePid = (JSON.parse(readFileSync(bridgeMetaPath, 'utf8')) as { pid: number }).pid;
      process.kill(bridgePid, 'SIGSTOP');

      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'codegraph', arguments: { op: 'explore', target: 'shutdown' } },
        }) + '\n',
      );
      await vi.waitFor(() => expect(existsSync(descendantPidFile)).toBe(true), { timeout: 5000 });
      launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));

      // Closing stdin triggers the real shutdown callback; the stopped bridge keeps Python cleanup pending.
      child.stdin?.end();

      // The CodeGraph tree dies immediately, before the 5 s force-exit fallback.
      await vi.waitFor(
        () => {
          expect(processAlive(descendantPid!)).toBe(false);
          expect(processAlive(launcherPid!)).toBe(false);
        },
        { timeout: 3000 },
      );

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        if (serverExitCode !== undefined) {
          resolve(serverExitCode);
          return;
        }
        const timer = setTimeout(() => reject(new Error(`server did not exit; stderr: ${stderr}`)), 15_000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(exitCode).toBe(1);
      expect(processAlive(descendantPid!)).toBe(false);
    } finally {
      child.kill('SIGKILL');
      for (const pid of [bridgePid, launcherPid, descendantPid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  }, 40_000);

  it('falls back to killing the child when synchronous exit cleanup cannot start taskkill', async () => {
    if (!POSIX) return;
    const pidFile = join(dir, 'win-sync-fallback.pid');
    const file = join(dir, 'win-sync-fallback-cli');
    writeFileSync(
      file,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
    );
    chmodSync(file, 0o755);
    const emptyPath = join(dir, 'empty-path');
    mkdirSync(emptyPath);
    const script = `
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const { existsSync } = await import('node:fs');
      const { runCodegraphCli } = await import('./src/tools/codegraph-tools.ts');
      runCodegraphCli(${JSON.stringify(file)}, [], ${JSON.stringify(dir)}).catch(() => {});
      const started = Date.now();
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(pidFile)})) {
          clearInterval(timer);
          process.exit(0);
        }
        if (Date.now() - started > 10000) process.exit(2);
      }, 20);
    `;
    const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, PATH: emptyPath },
      stdio: 'ignore',
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      host.on('error', reject);
      host.on('exit', (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    try {
      await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone when cleanup works.
      }
    }
  });

  async function runSignalHostCase(
    signal: NodeJS.Signals,
    label: string,
    hostHandler?: 'persistent' | 'once',
  ): Promise<void> {
    const { file, launcherPidFile, descendantPidFile } = launcherCli(`sdk-${label}-${signal}`);
    const handledFile = join(dir, `handled-${label}-${signal}`);
    const handlerScript = !hostHandler
      ? ''
      : hostHandler === 'persistent'
        ? `process.on(${JSON.stringify(signal)}, () => {
             writeFileSync(${JSON.stringify(handledFile)}, 'persistent');
           });
           setInterval(() => {}, 1000);`
        : `process.once(${JSON.stringify(signal)}, () => {
             writeFileSync(${JSON.stringify(handledFile)}, 'once');
             setTimeout(() => process.exit(24), 300);
           });`;
    const script = `
      ${hostHandler ? "import { writeFileSync } from 'node:fs';" : ''}
      import { runCodegraphCli } from './src/tools/codegraph-tools.ts';
      ${handlerScript}
      runCodegraphCli(${JSON.stringify(file)}, [], ${JSON.stringify(dir)}).catch(() => {});
    `;
    const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: PROJECT_ROOT,
      stdio: 'ignore',
    });
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`host did not exit after ${signal}`)), 5000);
      host.on('error', reject);
      host.on('exit', (code, exitSignal) => {
        clearTimeout(timer);
        resolve({ code, signal: exitSignal });
      });
    });
    let launcherPid: number | undefined;
    let descendantPid: number | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(descendantPidFile)).toBe(true), { timeout: 5000 });
      launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));
      host.kill(signal);
      await vi.waitFor(
        () => {
          expect(processAlive(descendantPid!)).toBe(false);
          expect(processAlive(launcherPid!)).toBe(false);
        },
        { timeout: 3000 },
      );
      if (hostHandler) {
        expect(readFileSync(handledFile, 'utf8')).toBe(hostHandler);
      }
      if (hostHandler === 'persistent') {
        expect(host.exitCode).toBeNull();
        expect(host.signalCode).toBeNull();
      } else {
        expect(await exitPromise).toEqual(hostHandler ? { code: 24, signal: null } : { code: null, signal });
      }
    } finally {
      host.kill('SIGKILL');
      for (const pid of [launcherPid, descendantPid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone when cleanup works.
        }
      }
    }
  }

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'kills a running query and keeps default termination when the SDK host receives %s',
    async (signal) => {
      if (!POSIX) return;
      await runSignalHostCase(signal, 'default');
    },
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'kills a running query and preserves a persistent host handler on %s',
    async (signal) => {
      if (!POSIX) return;
      await runSignalHostCase(signal, 'persistent', 'persistent');
    },
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'kills a running query and preserves a once-only host handler on %s',
    async (signal) => {
      if (!POSIX) return;
      await runSignalHostCase(signal, 'once', 'once');
    },
  );

  it('lets the standalone once-only shutdown handler run when SIGTERM arrives during a query', async () => {
    if (!POSIX) return;
    const { file, launcherPidFile, descendantPidFile } = launcherCli('standalone-sigterm');
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          OMC_ENABLE_TOOLS: 'codegraph',
          OMC_DISABLE_TOOLS: '',
          OMC_TASK_LIST: '',
          OMC_CODEGRAPH_BIN: file,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const pending = new Map<number, (message: unknown) => void>();
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line) continue;
        let message: { id?: number };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message.id === 'number') {
          const resolve = pending.get(message.id);
          pending.delete(message.id);
          resolve?.(message);
        }
      }
    });
    const request = (id: number, method: string, params: unknown) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timed out waiting for ${method}; stderr: ${stderr}`));
        }, 20_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    let launcherPid: number | undefined;
    let descendantPid: number | undefined;
    try {
      const initialized = await request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'standalone-signal-test', version: '1.0.0' },
      });
      expect(initialized.error).toBeUndefined();
      child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'codegraph', arguments: { op: 'explore', target: 'sigterm' } },
        }) + '\n',
      );
      await vi.waitFor(() => expect(existsSync(descendantPidFile)).toBe(true), { timeout: 5000 });
      launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`server did not exit; stderr: ${stderr}`)), 15_000);
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      child.kill('SIGTERM');
      expect(await exitPromise).toEqual({ code: 0, signal: null });
      await vi.waitFor(
        () => {
          expect(processAlive(descendantPid!)).toBe(false);
          expect(processAlive(launcherPid!)).toBe(false);
        },
        { timeout: 3000 },
      );
    } finally {
      child.kill('SIGKILL');
      for (const pid of [launcherPid, descendantPid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  }, 30_000);

  it('hardens Windows executable lookup before resolving the session root', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const saved = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      fakeCli({
        stdout: JSON.stringify({ initialized: true, projectPath: projectRoot, fileCount: 0, nodeCount: 0, edgeCount: 0 }),
      });
      const result = await bindCodegraphTool(projectRoot).handler({ op: 'status' });
      expect(result.isError).toBeFalsy();
      expect(gitProbeEnv).toBe('1');
    } finally {
      Object.defineProperty(process, 'platform', platform!);
      if (saved === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
      else process.env.NoDefaultCurrentDirectoryInExePath = saved;
    }
  });

  it('hardens Windows executable lookup before spawning the CLI', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const envFile = join(dir, 'hardened-env.txt');
    const saved = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const file = join(dir, 'hardened-cli');
    writeFileSync(
      file,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(envFile)}, String(process.env.NoDefaultCurrentDirectoryInExePath));\nprocess.stdout.write('ok');\n`,
    );
    chmodSync(file, 0o755);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const result = await runCodegraphCli(file, [], dir);
      expect(result.code).toBe(0);
      expect(readFileSync(envFile, 'utf8')).toBe('1');
      expect(process.env.NoDefaultCurrentDirectoryInExePath).toBe('1');
    } finally {
      Object.defineProperty(process, 'platform', platform!);
      if (saved === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
      else process.env.NoDefaultCurrentDirectoryInExePath = saved;
    }
  });

  it('falls back when Windows taskkill exits nonzero without killing the child', async () => {
    const binDir = join(dir, 'taskkill-exit1');
    mkdirSync(binDir);
    const taskkill = join(binDir, 'taskkill');
    writeFileSync(taskkill, `#!${process.execPath}\nprocess.exit(1);\n`);
    chmodSync(taskkill, 0o755);
    process.env.PATH = binDir;
    const pidFile = join(dir, 'win-taskkill-exit1.pid');
    const file = join(dir, 'win-taskkill-exit1-cli');
    writeFileSync(
      file,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
    );
    chmodSync(file, 0o755);
    const running = runCodegraphCli(file, [], dir);
    let pid: number | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 3000 });
      pid = Number(readFileSync(pidFile, 'utf8'));
      killActiveCodegraphChildren('win32');
      await vi.waitFor(() => expect(processAlive(pid!)).toBe(false), { timeout: 3000 });
    } finally {
      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      await running.catch(() => undefined);
    }
  });

  it('kills a running query on MCP shutdown, so no CLI is orphaned', async () => {
    if (!POSIX) return;
    const pidFile = join(dir, 'active-cli.pid');
    const file = join(dir, 'active-cli');
    writeFileSync(
      file,
      `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
    );
    chmodSync(file, 0o755);
    // The default 60 s deadline must not end this run: the shutdown kill does.
    const running = runCodegraphCli(file, [], dir);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    killActiveCodegraphChildren();
    const result = await running;
    expect(result.stderr).toContain('terminated by signal SIGKILL');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
  });

  it('rejects a CLI that writes more than 8 MiB to stdout, so the answer is never held whole', async () => {
    const file = join(dir, 'huge-stdout-cli');
    writeFileSync(file, '#!/usr/bin/env node\nprocess.stdout.write("x".repeat(9 * 1024 * 1024));\n');
    chmodSync(file, 0o755);
    await expect(runCodegraphCli(file, [], dir)).rejects.toThrow(/output is too large/);
  });

  it('rejects a CLI that writes more than 8 MiB to stderr', async () => {
    const file = join(dir, 'huge-stderr-cli');
    writeFileSync(file, '#!/usr/bin/env node\nprocess.stderr.write("x".repeat(9 * 1024 * 1024));\n');
    chmodSync(file, 0o755);
    await expect(runCodegraphCli(file, [], dir)).rejects.toThrow(/output is too large/);
  });

  it('kills a CLI that passes the 8 MiB process output limit, with no child left behind', async () => {
    if (!POSIX) return;
    const pidFile = join(dir, 'huge-cli.pid');
    const file = join(dir, 'huge-cli');
    writeFileSync(
      file,
      `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => process.stdout.write('x'.repeat(64 * 1024)), 1);\n`,
    );
    chmodSync(file, 0o755);
    await expect(runCodegraphCli(file, [], dir)).rejects.toThrow(/output is too large/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
  });

  it('reports an oversized CLI answer as a bounded error, not as output', async () => {
    const file = join(dir, 'huge-answer-cli');
    writeFileSync(file, '#!/usr/bin/env node\nprocess.stdout.write("x".repeat(9 * 1024 * 1024));\n');
    chmodSync(file, 0o755);
    process.env.OMC_CODEGRAPH_BIN = file;
    const result = await run({ op: 'status' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('output is too large');
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThan(1024);
  });

  it('stops a CLI that runs past the time limit', async () => {
    const file = join(dir, 'slow-cli');
    writeFileSync(file, '#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n');
    chmodSync(file, 0o755);
    await expect(runCodegraphCli(file, [], dir, 200)).rejects.toThrow(/timed out/);
  });

  it('still settles the deadline when the CLI ignores SIGTERM, and kills it', async () => {
    if (!POSIX) return;
    const pidFile = join(dir, 'stubborn-cli.pid');
    const file = join(dir, 'stubborn-cli');
    writeFileSync(
      file,
      `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
    );
    chmodSync(file, 0o755);
    const started = Date.now();
    await expect(runCodegraphCli(file, [], dir, 300)).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(5000);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
  });

  it('resolves a signal termination as a diagnostic run, not as a raw error', async () => {
    if (!POSIX) return;
    const file = join(dir, 'signal-cli');
    writeFileSync(file, '#!/usr/bin/env node\nprocess.stderr.write("boom");\nprocess.kill(process.pid, "SIGKILL");\n');
    chmodSync(file, 0o755);
    const runResult = await runCodegraphCli(file, [], dir);
    expect(runResult.code).not.toBe(0);
    expect(runResult.stderr).toContain('terminated by signal SIGKILL');
  });

  it('frames and caps the diagnostics of a CLI killed by a signal, so a crash cannot escape the trust boundary', async () => {
    if (!POSIX) return;
    const file = join(dir, 'crashing-cli');
    writeFileSync(
      file,
      '#!/usr/bin/env node\nprocess.stderr.write("boom" + "x".repeat(200 * 1024));\nprocess.kill(process.pid, "SIGKILL");\n',
    );
    chmodSync(file, 0o755);
    process.env.OMC_CODEGRAPH_BIN = file;
    const result = await run({ op: 'status' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('terminated by signal SIGKILL');
    expect(result.content[0].text).toContain('--- UNTRUSTED CLI RESPONSE (codegraph:status) ---');
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(24 * 1024);
  });
});
