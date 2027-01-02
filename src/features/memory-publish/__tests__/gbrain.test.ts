/**
 * The gbrain sink against a fake `gbrain` command: the project page first, then one page per entry, the request ids, the already-present
 * answers, the retries and the stops, the flags an older gbrain refuses, the cut of a long page, and the security switch: under it no
 * command starts and the entry is held.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryEgress, type MemoryEgress } from '../../../../scripts/lib/memory-egress.mjs';
import { createGbrainSink, type GbrainCommandResult, GBRAIN_MAX_CONTENT_CHARS, launchOf, runGbrainCommand } from '../gbrain.js';
import { projectSegment, type PublishEntry } from '../queue.js';

// The spawn of the command runner is a pass-through spy: a test replaces it once to hand out a child whose kill fails.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

// A stand-in for the gbrain command: it logs its arguments and the page on stdin, then answers by GBRAIN_MODE.
const FAKE_GBRAIN = `#!/bin/sh
printf '%s\\n' "$*" >> "$GBRAIN_LOG"
cat > "$GBRAIN_STDIN"
case "$GBRAIN_MODE" in
  revision)
    printf '{"code":"revision_required","message":"page exists"}\\n'
    exit 1 ;;
  transient)
    printf '{"code":"locked","retryable":true,"message":"database is locked"}\\n'
    exit 1 ;;
  config)
    printf '{"code":"not_initialized","message":"brain is not initialized"}\\n'
    exit 1 ;;
  refused)
    printf '{"code":"too_large","message":"page is too large"}\\n'
    exit 1 ;;
  flags)
    case "$*" in
      *--content-origin*)
        printf '{"code":"unknown_flag","message":"unknown flag --content-origin"}\\n'
        exit 1 ;;
    esac ;;
esac
printf '{"status":"ok"}\\n'
exit 0
`;

let root: string;
let bin: string;
let log: string;
let stdinFile: string;
let egress: MemoryEgress;

const SWITCH = '{ "security": { "disableExternalLLM": true } }';

/** The switch of the root directory, the directory the egress is for. */
function setSwitch(): void {
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'omc.jsonc'), SWITCH);
}

function clearSwitch(): void {
  rmSync(join(root, '.claude', 'omc.jsonc'), { force: true });
}

function entry(key: string, overrides: Partial<PublishEntry> = {}): PublishEntry {
  return {
    project: '/work/demo',
    key,
    kind: 'wiki',
    title: `Title ${key}`,
    body: `Body of ${key}.\n`,
    tags: [],
    sources: [],
    created: '2026-12-18T00:00:00.000Z',
    sinks: ['gbrain'],
    ...overrides,
  };
}

function calls(): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-gbrain-sink-')));
  bin = join(root, 'gbrain');
  log = join(root, 'calls.log');
  stdinFile = join(root, 'stdin.md');
  writeFileSync(bin, FAKE_GBRAIN);
  chmodSync(bin, 0o755);
  // The user configuration is kept out of the test, so no config of this machine applies.
  egress = createMemoryEgress({
    cwd: root,
    gitTop: null,
    anchor: root,
    root,
    memoryRoot: null,
    locationUnknown: false,
    env: { XDG_CONFIG_HOME: join(root, 'config'), APPDATA: join(root, 'config') },
  });
  vi.stubEnv('GBRAIN_LOG', log);
  vi.stubEnv('GBRAIN_STDIN', stdinFile);
  vi.stubEnv('GBRAIN_MODE', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('gbrain sink', () => {
  it('writes the project page once, before the first entry of a project', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    expect(await sink.publish(entry('auth.md'))).toEqual({ kind: 'done' });
    const first = calls();
    expect(first).toHaveLength(2);
    expect(first[0]).toMatch(/^put omc\/projects\/demo-[0-9a-f]{8} --request-id /);
    expect(first[1]).toMatch(new RegExp(`^put omc/obs/source-1/${projectSegment('/work/demo')}/auth --request-id `));

    expect(await sink.publish(entry('billing.md'))).toEqual({ kind: 'done' });
    expect(calls()).toHaveLength(3);
  });

  it('keeps the observation pages of two projects with one name apart', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    await sink.publish(entry('auth.md'));
    await sink.publish(entry('auth.md', { project: '/other/demo' }));
    const observations = calls().filter(line => line.includes('/obs/'));
    expect(observations).toHaveLength(2);
    expect(observations[0]).not.toEqual(observations[1]);
  });

  it('never passes --force, and links the observation page to the project page', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    await sink.publish(entry('auth.md'));
    expect(calls().some(line => line.includes('--force'))).toBe(false);
    const page = readFileSync(stdinFile, 'utf8');
    expect(page).toContain('type: note');
    expect(page).toMatch(/\[\[omc\/projects\/demo-[0-9a-f]{8}\]\]/);
  });

  it('counts revision_required as written and does not retry it', async () => {
    vi.stubEnv('GBRAIN_MODE', 'revision');
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    expect(await sink.publish(entry('auth.md'))).toEqual({ kind: 'done' });
    expect(calls()).toHaveLength(2);
  });

  it('retries a transient answer and leaves the entry for the drain to retry', async () => {
    vi.stubEnv('GBRAIN_MODE', 'transient');
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    expect(await sink.publish(entry('auth.md'))).toMatchObject({ kind: 'retry', reason: expect.stringContaining('locked') });
    expect(calls()).toHaveLength(1);
  });

  it('stops the sink on a configuration failure and writes nothing more', async () => {
    vi.stubEnv('GBRAIN_MODE', 'config');
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    expect(await sink.publish(entry('auth.md'))).toMatchObject({ kind: 'stop', reason: expect.stringContaining('not_initialized') });
    expect(calls()).toHaveLength(1);
  });

  it('drops the write flags an older gbrain refuses and goes on without them', async () => {
    vi.stubEnv('GBRAIN_MODE', 'flags');
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    expect(await sink.publish(entry('auth.md'))).toEqual({ kind: 'done' });
    const lines = calls();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('--content-origin');
    expect(lines[1]).not.toContain('--content-origin');
    expect(lines[2]).not.toContain('--content-origin');
  });

  it('skips an entry whose content gbrain refuses, and goes on with the sink', async () => {
    vi.stubEnv('GBRAIN_MODE', 'refused');
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    expect(await sink.publish(entry('auth.md'))).toMatchObject({ kind: 'skip', reason: expect.stringContaining('too_large') });
    expect(calls()).toHaveLength(2);
  });

  it('kills a command that runs past its time limit and reports it as timed out', async () => {
    const slow = join(root, 'slow-gbrain');
    writeFileSync(slow, '#!/bin/sh\nexec sleep 5\n');
    chmodSync(slow, 0o755);
    const result = await runGbrainCommand(slow, [], '', 200);
    expect(result.timedOut).toBe(true);
  });

  it('keeps the timeout result when the kill of the timed-out command fails', async () => {
    // Node emits 'error' synchronously when a kill fails (not ESRCH); that error must not replace the timeout.
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill: (): boolean => {
        child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
        return false;
      },
    });
    vi.mocked(spawn).mockImplementationOnce(() => child as unknown as ReturnType<typeof spawn>);
    const result = await runGbrainCommand('stuck-gbrain', [], '', 20);
    expect(result).toEqual({ exitCode: null, stdout: '', stderr: '', timedOut: true });
  });

  it('stops the sink when the binary is missing', async () => {
    const sink = createGbrainSink({ bin: join(root, 'no-such-gbrain'), prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    const result = await sink.publish(entry('auth.md'));
    expect(result.kind).toBe('stop');
    expect(result).toMatchObject({ reason: expect.stringContaining('ENOENT') });
  });

  it('cuts a page longer than the cap and keeps the project link', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    await sink.publish(entry('long.md', { body: 'x'.repeat(GBRAIN_MAX_CONTENT_CHARS + 5000) }));
    const page = readFileSync(stdinFile, 'utf8');
    expect(page.length).toBeLessThanOrEqual(GBRAIN_MAX_CONTENT_CHARS);
    expect(page).toMatch(/\[\[omc\/projects\/demo-[0-9a-f]{8}\]\]/);
  });

  it('uses the slug prefix it is given', async () => {
    const sink = createGbrainSink({ bin, prefix: 'notes/claude', sourceId: 'source-1', egressFor: () => egress });
    await sink.publish(entry('auth.md'));
    expect(calls()[0]).toMatch(/^put notes\/claude\/projects\//);
  });

  it('holds the entry under the switch and starts no gbrain command', async () => {
    setSwitch();
    const run = vi.fn(runGbrainCommand);
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress, run });
    expect(await sink.publish(entry('auth.md'))).toMatchObject({ kind: 'hold', reason: expect.any(String) });
    expect(run).not.toHaveBeenCalled();
    expect(calls()).toEqual([]);
  });

  it('holds the project page under the switch, and never starts the observation page', async () => {
    setSwitch();
    const run = vi.fn(runGbrainCommand);
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress, run });
    expect(await sink.publish(entry('auth.md'))).toMatchObject({ kind: 'hold' });
    expect(run).not.toHaveBeenCalled();
  });

  it('holds the observation page when the switch goes on after the project page was written', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    expect(await sink.publish(entry('auth.md'))).toEqual({ kind: 'done' });
    expect(calls()).toHaveLength(2);
    setSwitch();
    expect(await sink.publish(entry('billing.md'))).toMatchObject({ kind: 'hold' });
    expect(calls()).toHaveLength(2);
  });

  it('runs the gbrain command for the next entry once the switch is lifted', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    setSwitch();
    expect(await sink.publish(entry('auth.md'))).toMatchObject({ kind: 'hold' });
    clearSwitch();
    expect(await sink.publish(entry('billing.md'))).toEqual({ kind: 'done' });
    const lines = calls();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^put omc\/projects\/demo-[0-9a-f]{8} /);
    expect(lines[1]).toMatch(new RegExp(`^put omc/obs/source-1/${projectSegment('/work/demo')}/billing `));
  });

  it('does not count the project as written when its page was held, so the page is written again', async () => {
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress });
    setSwitch();
    expect(await sink.publish(entry('auth.md'))).toMatchObject({ kind: 'hold' });
    clearSwitch();
    expect(await sink.publish(entry('auth.md'))).toEqual({ kind: 'done' });
    const lines = calls();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^put omc\/projects\/demo-[0-9a-f]{8} /);
  });

  it('stops the sink when cmd.exe refuses an argument, since a retry would meet the same refusal', async () => {
    const run = vi.fn(async (): Promise<GbrainCommandResult> => ({
      exitCode: null,
      stdout: '',
      stderr: 'cannot pass an argument through cmd.exe: it holds a percent sign',
      timedOut: false,
      spawnCode: 'EREFUSED',
    }));
    const sink = createGbrainSink({ bin, prefix: 'omc', sourceId: 'source-1', egressFor: () => egress, run });
    expect(await sink.publish(entry('auth.md'))).toEqual({
      kind: 'stop',
      reason: 'cannot pass an argument through cmd.exe: it holds a percent sign',
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  // The Windows rules run through the platform and PATH arguments, so every system runs them.
  it('refuses a bare command name that PATH does not hold, instead of starting a file of that name', () => {
    const empty = join(root, 'empty-path');
    mkdirSync(empty);
    let code: string | undefined;
    try {
      launchOf('gbrain.cmd', ['put'], 'win32', empty);
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    expect(code).toBe('ENOENT');
  });

  it('refuses a relative path, since it would read a file of the working directory', () => {
    expect(() => launchOf('bin/gbrain.cmd', ['put'], 'win32', '')).toThrow('is not an absolute path');
  });

  it('starts a bare command name through the file that PATH holds', () => {
    const dir = join(root, 'path-bin');
    mkdirSync(dir);
    const shim = join(dir, 'gbrain.cmd');
    writeFileSync(shim, '@echo off\r\n');
    const start = launchOf('gbrain.cmd', ['put'], 'win32', dir);
    expect([start.file, ...start.args].join(' ')).toContain(shim);
  });
});
