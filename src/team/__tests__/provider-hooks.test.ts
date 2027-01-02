import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { clearResolvedPathCache } from '../model-contract.js';
import {
  codexHooksStatus,
  installCodexHooks,
  installCursorHooks,
  removeCodexHooks,
  removeCursorHooks,
  type CodexHooksOptions,
} from '../provider-hooks.js';

// Fake `codex app-server`: one JSON object per line on stdin and stdout. Its hooks come from $CODEX_HOME/hooks.json and its
// trust state from STUB_TRUST, so trust survives from one process to the next. STUB_LOG gets one line per request.
// STUB_MODE: accept (default), silent-list (never answers hooks/list), silent-write (never answers config/batchWrite),
// reject-trust (answers config/batchWrite but stores nothing), reject-trust-edit (reject-trust, and hooks.json gets a
// user edit while the batch is handled), no-command-windows (hooks/list omits commandWindows).
const STUB = String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const log = (line) => fs.appendFileSync(process.env.STUB_LOG, line + '\n');
const mode = process.env.STUB_MODE;
const trustFile = process.env.STUB_TRUST;
const hookFile = path.join(process.env.CODEX_HOME, 'hooks.json');
const readTrust = () => (fs.existsSync(trustFile) ? JSON.parse(fs.readFileSync(trustFile, 'utf8')) : {});
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
function listed() {
  const doc = fs.existsSync(hookFile) ? JSON.parse(fs.readFileSync(hookFile, 'utf8')) : {};
  const trust = readTrust();
  const hooks = [];
  for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
    groups.forEach((group, groupIndex) => {
      for (const hook of group.hooks) {
        const key = event + '#' + groupIndex;
        const currentHash = createHash('sha256').update(JSON.stringify([event, hook.command])).digest('hex');
        const trustStatus = trust[key] === currentHash ? 'trusted' : 'untrusted';
        const commandWindows = mode === 'no-command-windows' ? undefined : hook.commandWindows;
        hooks.push({ key, eventName: event, command: hook.command, commandWindows, currentHash, trustStatus });
      }
    });
  }
  return hooks;
}
function handle(message) {
  if (message.method === 'initialized') return;
  log('method ' + message.method);
  if (message.method === 'initialize') return send({ id: message.id, result: { userAgent: 'codex-stub' } });
  if (message.method === 'hooks/list') {
    if (mode === 'silent-list') return;
    const data = [{ cwd: message.params.cwds[0], hooks: listed(), warnings: [], errors: [] }];
    return send({ id: message.id, result: { data } });
  }
  if (message.method === 'config/batchWrite') {
    log('batch ' + JSON.stringify(message.params));
    if (mode === 'silent-write') return;
    if (mode !== 'reject-trust' && mode !== 'reject-trust-edit') {
      const trust = readTrust();
      for (const edit of message.params.edits) {
        for (const [key, state] of Object.entries(edit.value)) trust[key] = state.trusted_hash;
      }
      fs.writeFileSync(trustFile, JSON.stringify(trust));
    }
    if (mode === 'reject-trust-edit') {
      const doc = JSON.parse(fs.readFileSync(hookFile, 'utf8'));
      fs.writeFileSync(hookFile, JSON.stringify({ ...doc, model: 'edited' }, null, 2) + '\n');
    }
    return send({ id: message.id, result: {} });
  }
  send({ id: message.id, error: { code: -32601, message: 'unknown method ' + message.method } });
}
log('pid ' + process.pid);
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    handle(JSON.parse(line));
  }
});
`;

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_RUNTIME_CLI_PATH', 'PATH', 'STUB_MODE', 'STUB_LOG', 'STUB_TRUST'];
const SCRIPT_NAME = 'provider-state-hook.mjs';
const USER_GROUP = { hooks: [{ type: 'command', command: 'user-stop-script', timeout: 10 }] };
const USER_CURSOR_ENTRY = { command: 'user-stop-script', timeout: 10 };
const CURSOR_EVENTS = ['beforeSubmitPrompt', 'preToolUse', 'postToolUse', 'postToolUseFailure', 'stop'];
const isWindows = process.platform === 'win32';

let root = '';
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-provider-hooks-')));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key): [string, string | undefined] => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = join(root, 'omc-home');
  process.env.OMC_RUNTIME_CLI_PATH = join(root, 'bridge', 'runtime-cli.cjs');
  process.env.STUB_LOG = join(root, 'stub.log');
  process.env.STUB_TRUST = join(root, 'stub-trust.json');
  delete process.env.STUB_MODE;
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', SCRIPT_NAME), 'process.exit(0);\n');
  writeFileSync(stubPath(), STUB);
  chmodSync(stubPath(), 0o755);
  clearResolvedPathCache();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

/** A directory standing in for a Codex home. The real one is never touched. */
function codexHome(): string {
  const dir = join(root, 'codex-home');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function hooksPath(): string {
  return join(codexHome(), 'hooks.json');
}

function stubPath(): string {
  return join(root, 'codex');
}

function scriptPath(): string {
  return getGlobalOmcStatePath('provider-hooks', SCRIPT_NAME);
}

function options(timeoutMs?: number): CodexHooksOptions {
  return { codexHome: codexHome(), binary: stubPath(), timeoutMs };
}

function userHooksFile(): string {
  return `${JSON.stringify({ model: 'kept', hooks: { Stop: [USER_GROUP] } }, null, 2)}\n`;
}

function logText(): string {
  return readFileSync(join(root, 'stub.log'), 'utf8');
}

/** The keys of the last config/batchWrite the stub received, sorted. */
function lastBatchKeys(): string[] {
  const batches = logText()
    .split('\n')
    .filter((line) => line.startsWith('batch '))
    .map((line) => JSON.parse(line.slice('batch '.length)) as { edits: Array<{ value: Record<string, unknown> }> });
  return batches[batches.length - 1].edits.flatMap((edit) => Object.keys(edit.value)).sort();
}

function readDocument(): { model?: string; hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>> } {
  return JSON.parse(readFileSync(hooksPath(), 'utf8'));
}

describe('installCodexHooks', () => {
  it.skipIf(isWindows)('keeps the user hook first, adds ours after it, and sends trust only for our keys', async () => {
    writeFileSync(hooksPath(), userHooksFile());

    const result = await installCodexHooks(options());

    expect(result).toEqual({ ok: true, message: expect.stringContaining('trusts') });
    const doc = readDocument();
    expect(doc.model).toBe('kept');
    expect(doc.hooks.Stop).toHaveLength(2);
    expect(doc.hooks.Stop[0]).toEqual(USER_GROUP);
    expect(lastBatchKeys()).toEqual([
      'Interrupt#0',
      'PermissionRequest#0',
      'PostToolUse#0',
      'PreToolUse#0',
      'SessionStart#0',
      'Stop#1',
      'UserPromptSubmit#0',
    ]);
  });

  it.skipIf(isWindows)('a second install leaves the bytes of hooks.json unchanged', async () => {
    writeFileSync(hooksPath(), userHooksFile());
    expect((await installCodexHooks(options())).ok).toBe(true);
    const first = readFileSync(hooksPath());

    const again = await installCodexHooks(options());

    expect(again.ok).toBe(true);
    expect(readFileSync(hooksPath()).equals(first)).toBe(true);
  });

  it.skipIf(isWindows)('restores hooks.json byte for byte when Codex still reports the hooks as untrusted', async () => {
    const original = userHooksFile();
    writeFileSync(hooksPath(), original);
    process.env.STUB_MODE = 'reject-trust';

    const result = await installCodexHooks(options());

    expect(result.ok).toBe(false);
    expect(result.message).toContain('still untrusted');
    expect(result.message).toContain('hooks.json was restored');
    expect(result.message).toContain('config.toml');
    expect(readFileSync(hooksPath(), 'utf8')).toBe(original);
  });

  it.skipIf(isWindows)('leaves hooks.json as the user changed it when Codex still reports the hooks as untrusted', async () => {
    writeFileSync(hooksPath(), userHooksFile());
    process.env.STUB_MODE = 'reject-trust-edit';

    const result = await installCodexHooks(options());

    expect(result.ok).toBe(false);
    expect(result.message).toContain('still untrusted');
    expect(result.message).toContain('hooks.json was left as it is; config.toml may keep unused trust entries for it.');
    expect(result.message).not.toContain('was restored');
    expect(readDocument().model).toBe('edited');
  });

  it.skipIf(isWindows)('removes the hooks.json it created when Codex does not accept the hooks', async () => {
    process.env.STUB_MODE = 'reject-trust';

    const result = await installCodexHooks(options());

    expect(result.ok).toBe(false);
    expect(existsSync(hooksPath())).toBe(false);
  });

  it.skipIf(isWindows)('stops at the time limit, leaves no app-server behind, and writes nothing when Codex never lists the hooks', async () => {
    const original = userHooksFile();
    writeFileSync(hooksPath(), original);
    process.env.STUB_MODE = 'silent-list';

    const started = Date.now();
    const result = await installCodexHooks(options(200));
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2000);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('did not answer in time');
    expect(result.message).toContain('nothing was changed');
    expect(readFileSync(hooksPath(), 'utf8')).toBe(original);
    expect(logText()).not.toContain('batch ');
    const pid = Number(/^pid (\d+)$/m.exec(logText())?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it.skipIf(isWindows)('reports that config.toml may keep trust entries when Codex stops answering after the trust request', async () => {
    const original = userHooksFile();
    writeFileSync(hooksPath(), original);
    process.env.STUB_MODE = 'silent-write';

    const result = await installCodexHooks(options(1000));

    expect(result.ok).toBe(false);
    expect(result.message).toContain('did not answer in time');
    expect(result.message).toContain('hooks.json was restored; config.toml may keep unused trust entries');
    expect(readFileSync(hooksPath(), 'utf8')).toBe(original);
  });

  it.skipIf(isWindows)('refuses unreadable JSON in hooks.json and leaves the file as it is', async () => {
    writeFileSync(hooksPath(), '{ not json');

    const result = await installCodexHooks(options());

    expect(result.ok).toBe(false);
    expect(result.message).toContain('not valid JSON');
    expect(readFileSync(hooksPath(), 'utf8')).toBe('{ not json');
  });

  it.skipIf(isWindows)('writes the Windows command with the script path quoted, even when the path has a space', async () => {
    process.env.OMC_HOME = join(root, 'omc home');

    const result = await installCodexHooks(options());

    expect(result.ok).toBe(true);
    const script = scriptPath();
    expect(script).toContain('omc home');
    const handler = readDocument().hooks.Stop[0].hooks[0];
    expect(handler.commandWindows).toBe(`node "${script}" codex`);
    expect(String(handler.command)).toContain(`'${script}'`);
  });

  it.skipIf(isWindows)('installs and reports trusted when the script path has an apostrophe and Codex lists no commandWindows', async () => {
    process.env.OMC_HOME = join(root, "O'Brien", 'omc-home');
    process.env.STUB_MODE = 'no-command-windows';
    writeFileSync(hooksPath(), userHooksFile());

    const result = await installCodexHooks(options());

    expect(result).toEqual({ ok: true, message: expect.stringContaining('trusts') });
    expect(scriptPath()).toContain("O'Brien");
    expect(await codexHooksStatus(options())).toEqual({ ok: true, message: 'trusted' });
  });

  it.skipIf(isWindows)('refuses on Windows when node is not on PATH, and writes nothing', async () => {
    const original = userHooksFile();
    writeFileSync(hooksPath(), original);
    const whereBin = join(root, 'where-bin');
    mkdirSync(whereBin);
    // Stands in for where.exe when node is not on PATH: it finds nothing and exits 1.
    writeFileSync(join(whereBin, 'where'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    process.env.PATH = whereBin;

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let result: Awaited<ReturnType<typeof installCodexHooks>>;
    try {
      result = await installCodexHooks(options());
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(result.ok).toBe(false);
    expect(result.message).toContain('node is not on PATH');
    expect(readFileSync(hooksPath(), 'utf8')).toBe(original);
  });
});

describe('removeCodexHooks', () => {
  it.skipIf(isWindows)('removes only our hooks and keeps the user hook', async () => {
    writeFileSync(hooksPath(), userHooksFile());
    expect((await installCodexHooks(options())).ok).toBe(true);

    const result = removeCodexHooks({ codexHome: codexHome() });

    expect(result).toEqual({ ok: true, message: expect.stringContaining('review hooks') });
    const doc = readDocument();
    expect(doc.hooks).toEqual({ Stop: [USER_GROUP] });
    expect(readFileSync(hooksPath(), 'utf8')).not.toContain(scriptPath());
    expect(existsSync(scriptPath())).toBe(true);
  });
});

describe('codexHooksStatus', () => {
  it.skipIf(isWindows)('reports not installed when hooks.json has none of our hooks', async () => {
    writeFileSync(hooksPath(), userHooksFile());

    expect(await codexHooksStatus(options())).toEqual({ ok: false, message: 'not installed' });
  });

  it.skipIf(isWindows)('reports trusted after an install', async () => {
    writeFileSync(hooksPath(), userHooksFile());
    expect((await installCodexHooks(options())).ok).toBe(true);

    expect(await codexHooksStatus(options())).toEqual({ ok: true, message: 'trusted' });
  });

  it.skipIf(isWindows)('recognizes our hook by its Windows command when its POSIX command is another one', async () => {
    writeFileSync(
      hooksPath(),
      `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-stop-script', commandWindows: `node "${scriptPath()}" codex`, timeout: 3 }] }] } }, null, 2)}\n`,
    );

    expect(await codexHooksStatus(options())).toEqual({
      ok: false,
      message: 'untrusted: UserPromptSubmit, PermissionRequest, PostToolUse, Stop',
    });
  });

  it.skipIf(isWindows)('refuses a hook whose Windows command is not text', async () => {
    writeFileSync(
      hooksPath(),
      `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-stop-script', commandWindows: 42, timeout: 3 }] }] } }, null, 2)}\n`,
    );

    expect(await codexHooksStatus(options())).toEqual({ ok: false, message: 'unexpected hooks/list response from Codex' });
  });

  it.skipIf(isWindows)('reports untrusted when Codex no longer trusts the installed hooks', async () => {
    writeFileSync(hooksPath(), userHooksFile());
    expect((await installCodexHooks(options())).ok).toBe(true);
    rmSync(join(root, 'stub-trust.json'));

    const result = await codexHooksStatus(options());

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/^untrusted: /);
  });
});

/** A directory standing in for a Cursor home. The real one is never touched. */
function cursorHome(): string {
  const dir = join(root, 'cursor-home');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function cursorHooksPath(): string {
  return join(cursorHome(), 'hooks.json');
}

interface CursorDocument {
  version?: number;
  hooks: Record<string, Array<{ command: string; timeout?: number }>>;
}

function readCursorDocument(): CursorDocument {
  return JSON.parse(readFileSync(cursorHooksPath(), 'utf8')) as CursorDocument;
}

/** Runs `run` with process.platform reported as Windows. */
function asWindows<T>(run: () => T): T {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    return run();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
}

/** Puts a stand-in `where` first on PATH. It prints `found` and exits 0, or exits 1 when `found` is null. */
function fakeWhere(found: string | null): void {
  const dir = join(root, 'where-bin');
  mkdirSync(dir, { recursive: true });
  const body = found === null ? 'exit 1' : `printf '%s\\n' '${found}'`;
  writeFileSync(join(dir, 'where'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  process.env.PATH = dir;
}

/** Runs a hooks.json command with sh, as Cursor does outside Windows, and returns its stdout. */
function runCursorCommand(command: string, env: NodeJS.ProcessEnv): string {
  return execFileSync('sh', ['-c', command], { env, input: '', encoding: 'utf8' });
}

/** Stands in for the hook script: records each run in $STUB_RAN and exits with $STUB_EXIT. */
const MARKER_SCRIPT = [
  "import { appendFileSync } from 'node:fs';",
  "appendFileSync(process.env.STUB_RAN, 'ran\\n');",
  "process.exit(Number(process.env.STUB_EXIT ?? '0'));",
  '',
].join('\n');

describe('installCursorHooks and removeCursorHooks', () => {
  it('keeps the user entry first, appends one entry per event, and sets version 1 when the file has none', () => {
    writeFileSync(cursorHooksPath(), `${JSON.stringify({ hooks: { stop: [USER_CURSOR_ENTRY] } }, null, 2)}\n`);

    const result = installCursorHooks({ cursorHome: cursorHome() });

    expect(result).toEqual({ ok: true, message: `Installed the OMC status hooks in ${cursorHooksPath()}.` });
    const doc = readCursorDocument();
    expect(doc.version).toBe(1);
    expect(Object.keys(doc.hooks).sort()).toEqual([...CURSOR_EVENTS].sort());
    expect(doc.hooks.stop).toHaveLength(2);
    expect(doc.hooks.stop[0]).toEqual(USER_CURSOR_ENTRY);
    expect(doc.hooks.stop[1]).toEqual({ command: expect.stringContaining(scriptPath()), timeout: 3 });
    expect(existsSync(scriptPath())).toBe(true);
  });

  it('a second install leaves the bytes unchanged and adds no entries', () => {
    writeFileSync(cursorHooksPath(), `${JSON.stringify({ hooks: { stop: [USER_CURSOR_ENTRY] } }, null, 2)}\n`);
    installCursorHooks({ cursorHome: cursorHome() });
    const first = readFileSync(cursorHooksPath());

    expect(installCursorHooks({ cursorHome: cursorHome() }).ok).toBe(true);

    expect(readFileSync(cursorHooksPath()).equals(first)).toBe(true);
    expect(readCursorDocument().hooks.stop).toHaveLength(2);
  });

  it('keeps an existing version', () => {
    writeFileSync(cursorHooksPath(), JSON.stringify({ version: 2, hooks: {} }));

    installCursorHooks({ cursorHome: cursorHome() });

    expect(readCursorDocument().version).toBe(2);
  });

  it('refuses unreadable JSON and leaves the file as it is', () => {
    writeFileSync(cursorHooksPath(), '{ not json');

    const result = installCursorHooks({ cursorHome: cursorHome() });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('not valid JSON');
    expect(readFileSync(cursorHooksPath(), 'utf8')).toBe('{ not json');
  });

  it('removal keeps the user entry and the script copy', () => {
    writeFileSync(cursorHooksPath(), `${JSON.stringify({ hooks: { stop: [USER_CURSOR_ENTRY] } }, null, 2)}\n`);
    installCursorHooks({ cursorHome: cursorHome() });

    const result = removeCursorHooks({ cursorHome: cursorHome() });

    expect(result).toEqual({ ok: true, message: `Removed the OMC status hooks from ${cursorHooksPath()}.` });
    expect(readCursorDocument().hooks).toEqual({ stop: [USER_CURSOR_ENTRY] });
    expect(readFileSync(cursorHooksPath(), 'utf8')).not.toContain(scriptPath());
    expect(existsSync(scriptPath())).toBe(true);
  });

  it('on Windows refuses when node is not on PATH, names Cursor, and writes nothing', () => {
    const original = `${JSON.stringify({ hooks: { stop: [USER_CURSOR_ENTRY] } }, null, 2)}\n`;
    writeFileSync(cursorHooksPath(), original);
    fakeWhere(null);

    const result = asWindows(() => installCursorHooks({ cursorHome: cursorHome() }));

    expect(result.ok).toBe(false);
    expect(result.message).toContain('node is not on PATH');
    expect(result.message).toContain('Cursor');
    expect(result.message).not.toContain('Codex');
    expect(readFileSync(cursorHooksPath(), 'utf8')).toBe(original);
    expect(existsSync(scriptPath())).toBe(false);
  });

  it('on Windows writes a command that starts with node and uses no POSIX shell syntax', () => {
    fakeWhere(process.execPath);

    const result = asWindows(() => installCursorHooks({ cursorHome: cursorHome() }));

    expect(result.ok).toBe(true);
    for (const event of CURSOR_EVENTS) {
      const command = readCursorDocument().hooks[event][0].command;
      expect(command).toBe(`node "${scriptPath()}" cursor ${event}`);
      expect(command).not.toMatch(/[;|&]|\bif\b|printf/);
    }
  });

  it.skipIf(isWindows)('outside Windows the command answers Cursor and runs no script without a team worker', () => {
    const ran = join(root, 'ran.log');
    writeFileSync(join(root, 'scripts', SCRIPT_NAME), MARKER_SCRIPT);
    installCursorHooks({ cursorHome: cursorHome() });
    const env: NodeJS.ProcessEnv = { ...process.env, STUB_RAN: ran };
    delete env.OMC_TEAM_WORKER;

    for (const event of CURSOR_EVENTS) {
      const command = readCursorDocument().hooks[event][0].command;
      expect(runCursorCommand(command, env)).toBe(event === 'beforeSubmitPrompt' ? '{"continue":true}' : '{}');
    }
    expect(existsSync(ran)).toBe(false);
  });

  it.skipIf(isWindows)('a failing script inside a team worker still leaves the exact answer', () => {
    const ran = join(root, 'ran.log');
    writeFileSync(join(root, 'scripts', SCRIPT_NAME), MARKER_SCRIPT);
    installCursorHooks({ cursorHome: cursorHome() });
    const env = { ...process.env, OMC_TEAM_WORKER: '1', STUB_RAN: ran, STUB_EXIT: '1' };

    expect(runCursorCommand(readCursorDocument().hooks.beforeSubmitPrompt[0].command, env)).toBe('{"continue":true}');
    expect(runCursorCommand(readCursorDocument().hooks.stop[0].command, env)).toBe('{}');
    expect(readFileSync(ran, 'utf8')).toBe('ran\nran\n');
  });
});
