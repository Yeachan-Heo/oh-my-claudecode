// The Jev state files at a named pipe (FIFO): the breaker file and its lock, the list lock of the task list, the reservation files of the agent and session pool, the daily check lock and the sweep lock of the previous hour, the per-minute request and no-response files, and the
// .omc-workspace marker of the state root, the agent-type, plan-write-guard and fork-skip log lines of the hook, and the shadow log line of the resolver. A read or
// an append that waits for the other end of the pipe never ends, so
// each case runs in a child process with a timeout (the pattern of provider-slots.test.ts): the child is ended, and the
// test fails with a reason instead of hanging the run. Each case with a pipe is paired with a control on a regular file.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { minuteKey, readBreaker } from '../../scripts/lib/jev-breaker.mjs';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const BREAKER_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'jev-breaker.mjs')).href;
const STATE_ROOT_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'state-root.mjs')).href;
const STATE_ROOT_CJS = join(REPO, 'scripts', 'lib', 'state-root.cjs');
const TEMPLATE_STATE_ROOT_URL = pathToFileURL(join(REPO, 'templates', 'hooks', 'lib', 'state-root.mjs')).href;
const PRE_TOOL_ENFORCER = join(REPO, 'scripts', 'pre-tool-enforcer.mjs');
const RESOLVER_URL = pathToFileURL(join(REPO, 'src', 'hooks', 'jev', 'resolver.ts')).href;
const POOL_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'jev-pool.mjs')).href;
const TASK_LIST_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'jev-task-list.mjs')).href;
const DELIVERY_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'jev-delivery-guard.mjs')).href;
const SHADOW_URL = pathToFileURL(join(REPO, 'scripts', 'lib', 'jev-shadow.mjs')).href;
const CHILD_TIMEOUT_MS = 30000;
// A fixed instant, so that the minute files of the tests have known names.
const NOW = Date.parse('2026-12-07T12:00:30Z');
const MINUTE_BEFORE = NOW - 60_000;

const J = (value: unknown): string => JSON.stringify(value);

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jev-state-fifo-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Run `script` in a child process, as an ES module (or as CommonJS when `commonJs` is set). The child gets only the
 * variables it needs: `status` is null when it was ended by the timeout, and `detail` says why it failed.
 */
function runChild(script: string, env: NodeJS.ProcessEnv = {}, commonJs = false): { status: number | null; stdout: string; detail: string } {
  const flags = commonJs ? [] : ['--input-type=module'];
  const run = spawnSync(process.execPath, [...flags, '--eval', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    timeout: CHILD_TIMEOUT_MS,
  });
  return { status: run.status, stdout: run.stdout, detail: run.error?.message ?? run.stderr };
}

/** The settings of jev-breaker.mjs for one state directory, as breakerSettings() builds them, with the request limit on. */
const settingsOf = (stateDir: string): string => `{ breaker: true, maxRpm: 10, base: ${J(stateDir)}, dir: ${J(stateDir)}, timeoutLow: false }`;

/** The directory name of state-root.mjs for a workspace without a readable identifier (the path hash). */
const pathIdentity = (root: string): string =>
  `${basename(root).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`;

/** The directory name of state-root.mjs for a workspace whose `.omc-workspace` names the identifier `id`. */
const idIdentity = (id: string): string => {
  const safe = id.replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${safe}-${createHash('sha256').update(safe).digest('hex').slice(0, 16)}`;
};

describe('jev-breaker: the per-minute request file at a named pipe', () => {
  it.skipIf(process.platform === 'win32')('a reservation does not wait for the pipe: it is granted without a line, and the pipe stays a pipe', () => {
    const fifo = join(dir, `rpm-${minuteKey(NOW)}`);
    execFileSync('mkfifo', [fifo]);
    const run = runChild(
      `const lib = await import(${J(BREAKER_URL)});\n` +
        `const settings = ${settingsOf(dir)};\n` +
        `const slot = lib.reserveRequest(settings, 'compaction', ${NOW});\n` +
        `process.stdout.write(JSON.stringify({ slot, granted: lib.grantedThisMinute(settings, ${NOW}) }));`,
    );
    expect(run.status, `the reservation returns (an append that waits for a reader never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ slot: { ok: true }, granted: 0 });
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a regular minute file takes the reservation as before (control)', () => {
    const file = join(dir, `rpm-${minuteKey(NOW)}`);
    writeFileSync(file, '', 'utf8');
    const run = runChild(
      `const lib = await import(${J(BREAKER_URL)});\n` +
        `const settings = ${settingsOf(dir)};\n` +
        `process.stdout.write(JSON.stringify({ slot: lib.reserveRequest(settings, 'compaction', ${NOW}), granted: lib.grantedThisMinute(settings, ${NOW}) }));`,
    );
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ slot: { ok: true, priority: 'medium', count: 1, threshold: 9, limit: 10 }, granted: 1 });
  });
});

describe('jev-breaker: the no-response files at a named pipe', () => {
  it.skipIf(process.platform === 'win32')('a no-response record does not wait for the pipe of its minute: no breaker opens', () => {
    const fifo = join(dir, `noresp-${minuteKey(NOW)}`);
    execFileSync('mkfifo', [fifo]);
    const run = runChild(
      `const lib = await import(${J(BREAKER_URL)});\n` +
        `const settings = ${settingsOf(dir)};\n` +
        `const opened = lib.recordFailure(settings, { reason: 'no-response', opens: false }, ${NOW}, 'compaction');\n` +
        `process.stdout.write(JSON.stringify({ opened: opened ?? null, open: lib.readBreaker(settings, ${NOW}) ?? null }));`,
    );
    expect(run.status, `the record returns (an append that waits for a reader never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ opened: null, open: null });
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it.skipIf(process.platform === 'win32')('the count of the earlier minute does not wait for a pipe in that minute', () => {
    const fifo = join(dir, `noresp-${minuteKey(MINUTE_BEFORE)}`);
    execFileSync('mkfifo', [fifo]);
    const run = runChild(
      `const lib = await import(${J(BREAKER_URL)});\n` +
        `const settings = ${settingsOf(dir)};\n` +
        `const opened = lib.recordFailure(settings, { reason: 'no-response', opens: false }, ${NOW}, 'compaction');\n` +
        `process.stdout.write(JSON.stringify({ opened: opened ?? null }));`,
    );
    expect(run.status, `the count returns (a read that waits for a writer never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ opened: null });
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });
});

describe('jev-breaker: the breaker file at a named pipe', () => {
  it.skipIf(process.platform === 'win32')('the breaker is read as closed without waiting for the pipe, and a request is admitted', () => {
    const fifo = join(dir, 'breaker.json');
    execFileSync('mkfifo', [fifo]);
    const run = runChild(
      `const lib = await import(${J(BREAKER_URL)});\n` +
        `const settings = ${settingsOf(dir)};\n` +
        `const open = lib.readBreaker(settings, ${NOW}) ?? null;\n` +
        `process.stdout.write(JSON.stringify({ open, admitted: lib.admitRequest(settings, 'compaction', ${NOW}) }));`,
    );
    expect(run.status, `the breaker is read (a read that waits for a writer never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ open: null, admitted: { granted: 1 } });
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it('a regular breaker file that is open is read as before (control)', () => {
    writeFileSync(join(dir, 'breaker.json'), J({ until: NOW + 60_000, reason: 'timeout', since: NOW - 1000 }), 'utf8');
    expect(readBreaker({ breaker: true, dir }, NOW)).toMatchObject({ until: NOW + 60_000, reason: 'timeout' });
  });
});

describe('jev-breaker: the breaker lock at a named pipe or a directory', () => {
  // The hook deadline ends the wait 760 ms after the call. A pipe judged by its mtime would still be a held lock then: it is
  // stale only 1 s after it was made, which is why the pipe is created in the child right before the call. The control's lock
  // is stamped 300 ms ahead of the clock, so it stays fresh at the deadline even on a slow runner.
  it.skipIf(process.platform === 'win32')('a pipe at the lock path is no lock: the breaker opens at once, and no pipe is left at the lock path', () => {
    const run = runChild(
      `const fs = await import('node:fs');\n` +
        `const cp = await import('node:child_process');\n` +
        `const lib = await import(${J(BREAKER_URL)});\n` +
        `const now = Date.now();\n` +
        `const lock = ${J(join(dir, 'breaker.json.lock'))};\n` +
        `const settings = { breaker: true, maxRpm: 10, base: ${J(dir)}, dir: ${J(dir)}, timeoutLow: false, hookDeadline: now + 700, settleMs: 0 };\n` +
        `cp.execFileSync('mkfifo', [lock]);\n` +
        `const opened = lib.recordFailure(settings, { reason: 'timeout', opens: true, seconds: 60 }, now, 'compaction') ?? null;\n` +
        `process.stdout.write(JSON.stringify({ opened, lockLeft: fs.existsSync(lock) }));`,
    );
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    const result = JSON.parse(run.stdout);
    expect(result.opened, 'the breaker is written before the deadline').toMatchObject({ reason: 'timeout' });
    expect(result.lockLeft, 'the pipe is moved aside and the lock is released').toBe(false);
    expect(lstatSync(join(dir, 'breaker.json')).isFile()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a directory at the lock path is no lock either: it is set aside, the breaker opens at once, and the lock path is free afterwards', () => {
    const run = runChild(
      `const fs = await import('node:fs');\n` +
        `const lib = await import(${J(BREAKER_URL)});\n` +
        `const now = Date.now();\n` +
        `const lock = ${J(join(dir, 'breaker.json.lock'))};\n` +
        `const settings = { breaker: true, maxRpm: 10, base: ${J(dir)}, dir: ${J(dir)}, timeoutLow: false, hookDeadline: now + 700, settleMs: 0 };\n` +
        `fs.mkdirSync(lock);\n` +
        `const opened = lib.recordFailure(settings, { reason: 'timeout', opens: true, seconds: 60 }, now, 'compaction') ?? null;\n` +
        `process.stdout.write(JSON.stringify({ opened, lockLeft: fs.existsSync(lock) }));`,
    );
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    const result = JSON.parse(run.stdout);
    expect(result.opened, 'the breaker is written before the deadline').toMatchObject({ reason: 'timeout' });
    expect(result.lockLeft, 'the directory is moved aside and the lock is released').toBe(false);
    expect(lstatSync(join(dir, 'breaker.json')).isFile()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a link that leads nowhere at the lock path is no lock: the breaker opens at once, and the link is removed', () => {
    // stat finds no target for this link, so the entry is judged by the link itself. The target is never created.
    const target = join(dir, 'missing-target');
    const run = runChild(
      `const fs = await import('node:fs');\n` +
        `const lib = await import(${J(BREAKER_URL)});\n` +
        `const now = Date.now();\n` +
        `const lock = ${J(join(dir, 'breaker.json.lock'))};\n` +
        `const settings = { breaker: true, maxRpm: 10, base: ${J(dir)}, dir: ${J(dir)}, timeoutLow: false, hookDeadline: now + 700, settleMs: 0 };\n` +
        `fs.symlinkSync(${J(target)}, lock);\n` +
        `const opened = lib.recordFailure(settings, { reason: 'timeout', opens: true, seconds: 60 }, now, 'compaction') ?? null;\n` +
        `process.stdout.write(JSON.stringify({ opened, lockLeft: fs.lstatSync(lock, { throwIfNoEntry: false }) !== undefined, targetExists: fs.existsSync(${J(target)}) }));`,
    );
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    const result = JSON.parse(run.stdout);
    expect(result.opened, 'the breaker is written before the deadline').toMatchObject({ reason: 'timeout' });
    expect(result.lockLeft, 'the link is moved aside and removed').toBe(false);
    expect(result.targetExists, 'the target is not created').toBe(false);
    expect(lstatSync(join(dir, 'breaker.json')).isFile()).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a link at the lock path to a device that refuses the open (ENXIO) with a fresh time is no lock: the breaker opens at once', () => {
    // Reads of the lock are refused (ENXIO), as they are for a terminal device with no controlling terminal, until this process takes the lock; the exclusive create is never refused. The lock path is
    // a link to /dev/null, a character device: stat sees it, and it is not a lock, so its mtime does not hold the breaker back. The mtime
    // seen through the patched statSync is now: a judgement by the mtime would hold the breaker back and fail the test.
    const run = runChild(
      `import fs from 'node:fs';\n` +
        `import { syncBuiltinESMExports } from 'node:module';\n` +
        `const open = fs.openSync;\n` +
        `const stat = fs.statSync;\n` +
        `fs.statSync = function (p, ...rest) { const s = stat.call(this, p, ...rest); return String(p).endsWith('breaker.json.lock') ? new Proxy(s, { get: (t, k) => (k === 'mtimeMs' ? Date.now() : Reflect.get(t, k)) }) : s; };\n` +
        `let refuse = true; fs.openSync = function (p, ...rest) { if (String(p).endsWith('breaker.json.lock')) { if (rest[0] === 'wx') { const fd = open.call(this, p, ...rest); refuse = false; return fd; } if (refuse) throw Object.assign(new Error('ENXIO: no such device or address'), { code: 'ENXIO' }); } return open.call(this, p, ...rest); };\n` +
        `syncBuiltinESMExports();\n` +
        `const lib = await import(${J(BREAKER_URL)});\n` +
        `const now = Date.now();\n` +
        `const lock = ${J(join(dir, 'breaker.json.lock'))};\n` +
        `const settings = { breaker: true, maxRpm: 10, base: ${J(dir)}, dir: ${J(dir)}, timeoutLow: false, hookDeadline: now + 700, settleMs: 0 };\n` +
        `fs.symlinkSync('/dev/null', lock);\n` +
        `const opened = lib.recordFailure(settings, { reason: 'timeout', opens: true, seconds: 60 }, now, 'compaction') ?? null;\n` +
        `process.stdout.write(JSON.stringify({ opened, lockLeft: fs.existsSync(lock) || fs.lstatSync(lock, { throwIfNoEntry: false }) !== undefined }));`,
    );
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    const result = JSON.parse(run.stdout);
    expect(result.opened, 'the breaker is written before the deadline').toMatchObject({ reason: 'timeout' });
    expect(result.lockLeft, 'the link is moved aside and removed').toBe(false);
  });

  it.skipIf(process.platform === 'win32')('a regular lock that is fresh holds the breaker back until the deadline (control)', () => {
    const run = runChild(
      `const fs = await import('node:fs');\n` +
        `const lib = await import(${J(BREAKER_URL)});\n` +
        `const now = Date.now();\n` +
        `const lock = ${J(join(dir, 'breaker.json.lock'))};\n` +
        `const settings = { breaker: true, maxRpm: 10, base: ${J(dir)}, dir: ${J(dir)}, timeoutLow: false, hookDeadline: now + 700, settleMs: 0 };\n` +
        `fs.writeFileSync(lock, JSON.stringify({ token: 'other', ts: now + 300 }), 'utf8');\n` +
        `const opened = lib.recordFailure(settings, { reason: 'timeout', opens: true, seconds: 60 }, now, 'compaction') ?? null;\n` +
        `process.stdout.write(JSON.stringify({ opened, token: JSON.parse(fs.readFileSync(lock, 'utf8')).token }));`,
    );
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ opened: null, token: 'other' });
    expect(existsSync(join(dir, 'breaker.json')), 'no breaker is written over a held lock').toBe(false);
  });
});

describe('jev-breaker: an unreadable regular lock is judged by its mtime', () => {
  // Reads of the lock are refused (EACCES), as for a lock another user owns; the exclusive create is never refused. A regular lock that
  // cannot be read is judged by its mtime: an old one is removed and the breaker opens, a fresh one holds the breaker back.
  const unreadableLockIn = (ageMs: number): string =>
    `import fs from 'node:fs';\n` +
    `import { syncBuiltinESMExports } from 'node:module';\n` +
    `const open = fs.openSync;\n` +
    `let refuse = true;\n` +
    `fs.openSync = function (p, ...rest) { if (String(p).endsWith('breaker.json.lock')) { if (rest[0] === 'wx') { const fd = open.call(this, p, ...rest); refuse = false; return fd; } if (refuse) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); } return open.call(this, p, ...rest); };\n` +
    `syncBuiltinESMExports();\n` +
    `const lib = await import(${J(BREAKER_URL)});\n` +
    `const now = Date.now();\n` +
    `const lock = ${J(join(dir, 'breaker.json.lock'))};\n` +
    `const settings = { breaker: true, maxRpm: 10, base: ${J(dir)}, dir: ${J(dir)}, timeoutLow: false, hookDeadline: now + 700, settleMs: 0 };\n` +
    `fs.writeFileSync(lock, 'not a token', 'utf8');\n` +
    `const at = new Date(now - ${ageMs});\n` +
    `fs.utimesSync(lock, at, at);\n` +
    `const opened = lib.recordFailure(settings, { reason: 'timeout', opens: true, seconds: 60 }, now, 'compaction') ?? null;\n` +
    `process.stdout.write(JSON.stringify({ opened: opened?.reason ?? null, lockLeft: fs.lstatSync(lock, { throwIfNoEntry: false }) !== undefined, breakerWritten: fs.existsSync(${J(join(dir, 'breaker.json'))}) }));`;

  it.skipIf(process.platform === 'win32')('an unreadable regular lock (EACCES) that is stale is removed, and the breaker opens', () => {
    const run = runChild(unreadableLockIn(3_600_000));
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ opened: 'timeout', lockLeft: false, breakerWritten: true });
  });

  it.skipIf(process.platform === 'win32')('an unreadable regular lock (EACCES) that is fresh holds the breaker back until the deadline (control)', () => {
    const run = runChild(unreadableLockIn(0));
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ opened: null, lockLeft: true, breakerWritten: false });
  });
});

describe('jev-task-list: the list lock at a pipe, a directory or a link to a device', () => {
  // withFileLock takes <list>.lock with an exclusive create and breaks a holder that is stale or not a regular file. The child runs it
  // once on a list path of the test folder; `setup` prepares the lock path (`lock` in the script). `refusal` makes the reads of the lock
  // fail with that error code, as a device with no terminal behind it does, until the child takes the lock; the exclusive create is not
  // patched.
  const lockIn = (setup: string, refusal?: string): string =>
    `import fs from 'node:fs';\n` +
    `import { syncBuiltinESMExports } from 'node:module';\n` +
    (refusal
      ? `const open = fs.openSync;\n` +
        `let refuse = true;\n` +
        `fs.openSync = function (p, ...rest) { if (String(p).endsWith('.lock')) { if (rest[0] === 'wx') { const fd = open.call(this, p, ...rest); refuse = false; return fd; } if (refuse) throw Object.assign(new Error('${refusal}: test refusal'), { code: '${refusal}' }); } return open.call(this, p, ...rest); };\n` +
        `syncBuiltinESMExports();\n`
      : '') +
    `const lib = await import(${J(TASK_LIST_URL)});\n` +
    `const list = ${J(join(dir, 'list.json'))};\n` +
    `const lock = list + '.lock';\n` +
    `${setup}\n` +
    `let calls = 0;\n` +
    `const ok = lib.withFileLock(list, () => { calls += 1; }, { OMC_TASK_LIST_LOG_DIR: ${J(dir)} });\n` +
    `process.stdout.write(JSON.stringify({ ok, calls, lockLeft: fs.lstatSync(lock, { throwIfNoEntry: false }) !== undefined }));`;

  const staleRegular = `fs.writeFileSync(lock, 'other', 'utf8'); const old = new Date(Date.now() - 3_600_000); fs.utimesSync(lock, old, old);`;

  it.skipIf(process.platform === 'win32')('a link to a device whose open is refused (ENXIO) is no list lock: it is moved aside and removed, and the list is written', () => {
    const run = runChild(lockIn(`fs.symlinkSync('/dev/null', lock);`, 'ENXIO'));
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, calls: 1, lockLeft: false });
    expect(lstatSync('/dev/null').isCharacterDevice(), 'the device is not touched').toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a link that leads nowhere at the list lock is no list lock: it is moved aside and removed, and the list is written', () => {
    const target = join(dir, 'missing-target');
    const run = runChild(lockIn(`fs.symlinkSync(${J(target)}, lock);`));
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, calls: 1, lockLeft: false });
    expect(existsSync(target), 'the target is not created').toBe(false);
  });

  it.skipIf(process.platform === 'win32')('a pipe at the list lock is no list lock: the list is written', () => {
    execFileSync('mkfifo', [join(dir, 'list.json.lock')]);
    const run = runChild(lockIn(''));
    expect(run.status, `the call returns (a read that waits for a writer never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, calls: 1, lockLeft: false });
  });

  it.skipIf(process.platform === 'win32')('a directory at the list lock is set aside, and the list is written', () => {
    mkdirSync(join(dir, 'list.json.lock'));
    const run = runChild(lockIn(''));
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, calls: 1, lockLeft: false });
  });

  it.skipIf(process.platform === 'win32')('a fresh regular lock holds the list back until the wait ends (control)', () => {
    const run = runChild(lockIn(`fs.writeFileSync(lock, JSON.stringify({ token: 'other', ts: Date.now() }), 'utf8');`));
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: false, calls: 0, lockLeft: true });
  });

  it.skipIf(process.platform === 'win32')('a stale regular lock is broken, and the list is written (control)', () => {
    const run = runChild(lockIn(staleRegular));
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, calls: 1, lockLeft: false });
  });

  it.skipIf(process.platform === 'win32')('a stale regular lock that cannot be opened (EACCES) stays a lock: the list is not written', () => {
    const run = runChild(lockIn(staleRegular, 'EACCES'));
    expect(run.status, `the call returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: false, calls: 0, lockLeft: true });
  });
});

describe('jev-pool: the reservation files at a named pipe or a directory', () => {
  // The reservation check of the session launcher and of the agent pool, run in a child process like the cases above.
  const reserveSessionIn = (folder: string, now: number): string =>
    `const pool = await import(${J(POOL_URL)});\n` +
    `const r = pool.reserveSession({ dir: ${J(folder)}, counted: 0, limit: 1, sessionId: 'probe', now: ${now}, env: {} });\n` +
    `process.stdout.write(JSON.stringify({ ok: r.ok, inFlight: r.inFlight, reserved: typeof r.file === 'string' }));`;

  it.skipIf(process.platform === 'win32')('a pipe in pool-sessions is no launch in flight: the launcher is granted, and the pipe stays a pipe', () => {
    mkdirSync(join(dir, 'pool-sessions'));
    const fifo = join(dir, 'pool-sessions', 'stray.json');
    execFileSync('mkfifo', [fifo]);
    const run = runChild(reserveSessionIn(dir, Date.now()));
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, inFlight: 0, reserved: true });
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it('a corrupt regular file in pool-sessions counts by its mtime while it is young (control)', () => {
    mkdirSync(join(dir, 'pool-sessions'));
    writeFileSync(join(dir, 'pool-sessions', 'stray.json'), 'not json', 'utf8');
    const run = runChild(reserveSessionIn(dir, Date.now()));
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: false, inFlight: 1, reserved: false });
  });

  // A device or a link to one can refuse the open itself (ENXIO, a terminal device with no controlling terminal in a process that has none).
  // The open is made to refuse here, through a patched openSync, for a path that is a link to a character device, so the test does not
  // depend on the terminal of the runner. The refusal must not fall back to the mtime: a fresh entry is not a reservation in flight.
  // The age of the entry is set through a patched statSync: fresh is now, old is more than a day ago, so each case fails on the mtime fallback it guards against.
  const refusingOpen = (path: string, age: 'fresh' | 'old'): string =>
    `import fs from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\n` +
    `const open = fs.openSync;\n` +
    `fs.openSync = function (p, ...rest) { if (String(p).includes('refuse-')) throw Object.assign(new Error('ENXIO: no such device or address'), { code: 'ENXIO' }); return open.call(this, p, ...rest); };\n` +
    `const stat = fs.statSync;\n` +
    `fs.statSync = function (p, ...rest) { const s = stat.call(this, p, ...rest); return String(p).includes('refuse-') ? new Proxy(s, { get: (t, k) => (k === 'mtimeMs' ? ${age === 'fresh' ? 'Date.now()' : 'Date.now() - 25 * 3_600_000'} : Reflect.get(t, k)) }) : s; };\n` +
    `syncBuiltinESMExports();\n` +
    `fs.symlinkSync('/dev/null', ${J(path)});\n`;

  it.skipIf(process.platform === 'win32')('a link to a device that refuses the open (ENXIO) at a fresh time is no launch in flight: the launcher is granted, and the link stays', () => {
    mkdirSync(join(dir, 'pool-sessions'));
    const folder = join(dir, 'pool-sessions', 'refuse-1.json');
    const setup = refusingOpen(folder, 'fresh');
    const run = runChild(setup + reserveSessionIn(dir, Date.now()));
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, inFlight: 0, reserved: true });
    expect(lstatSync(folder).isSymbolicLink(), 'the link is not removed by the refusal').toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a link to a device that refuses the open (ENXIO) in pool-agents is neither counted nor removed', () => {
    mkdirSync(join(dir, 'pool-agents'));
    const folder = join(dir, 'pool-agents', 'refuse-1.json');
    const setup = refusingOpen(folder, 'old');
    const run = runChild(setup + reserveAgentIn(dir, Date.now()));
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, occupied: 0, reserved: true });
    expect(lstatSync(folder).isSymbolicLink(), 'the link is not removed by the refusal').toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a directory named with .json in pool-sessions is no launch in flight: the launcher is granted, and the directory stays', () => {
    mkdirSync(join(dir, 'pool-sessions'));
    const folder = join(dir, 'pool-sessions', 'stray.json');
    mkdirSync(folder);
    const run = runChild(reserveSessionIn(dir, Date.now()));
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, inFlight: 0, reserved: true });
    expect(lstatSync(folder).isDirectory(), 'the directory is not removed').toBe(true);
  });

  // One agent slot in total: the reservation is granted only when the entries in the folder take no slot.
  const reserveAgentIn = (folder: string, now: number): string =>
    `const pool = await import(${J(POOL_URL)});\n` +
    `const r = pool.reserveAgent({ dir: ${J(folder)}, sessionId: 'probe', toolUseId: 'tool', subagentType: 'general-purpose', now: ${now}, env: { OMC_JEV_POOL_MAX_AGENTS: '1' } });\n` +
    `process.stdout.write(JSON.stringify({ ok: r.ok, occupied: r.occupied, reserved: typeof r.file === 'string' }));`;

  it.skipIf(process.platform === 'win32')('a pipe in pool-agents is neither counted nor removed, even when it is older than the alive TTL', () => {
    mkdirSync(join(dir, 'pool-agents'));
    const fifo = join(dir, 'pool-agents', 'stray.json');
    execFileSync('mkfifo', [fifo]);
    const old = new Date(Date.now() - 25 * 3_600_000);
    utimesSync(fifo, old, old);
    const run = runChild(reserveAgentIn(dir, Date.now()));
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, occupied: 0, reserved: true });
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not removed by the sweep').toBe(true);
  });

  it('a corrupt regular file in pool-agents older than the alive TTL is swept (control)', () => {
    mkdirSync(join(dir, 'pool-agents'));
    const file = join(dir, 'pool-agents', 'stray.json');
    writeFileSync(file, 'not json', 'utf8');
    const old = new Date(Date.now() - 25 * 3_600_000);
    utimesSync(file, old, old);
    const run = runChild(reserveAgentIn(dir, Date.now()));
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, occupied: 0, reserved: true });
    expect(existsSync(file), 'the stale corrupt file is swept').toBe(false);
  });

  it.skipIf(process.platform === 'win32')('a directory named with .json in pool-agents is neither counted nor removed', () => {
    mkdirSync(join(dir, 'pool-agents'));
    const folder = join(dir, 'pool-agents', 'stray.json');
    mkdirSync(folder);
    const run = runChild(reserveAgentIn(dir, Date.now()));
    expect(run.status, `the reservation returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, occupied: 0, reserved: true });
    expect(lstatSync(folder).isDirectory(), 'the directory is not removed').toBe(true);
  });
});

describe('jev-delivery: the daily check lock at a named pipe, a directory or a link', () => {
  // The claim of the daily check runs in a child process, with a fake worker that is counted. `setup` prepares the lock path
  // (`lock` in the script) before the claim. The lock is read back afterwards: a claimed lock is a new regular file.
  const dailyCheckIn = (setup: string): string => {
    const configDir = join(dir, 'config');
    const logDir = join(dir, 'log');
    return (
      `const fs = await import('node:fs');\n` +
      `const cp = await import('node:child_process');\n` +
      `const g = await import(${J(DELIVERY_URL)});\n` +
      `const configDir = ${J(configDir)};\n` +
      `const logDir = ${J(logDir)};\n` +
      `const deliveryDir = ${J(join(configDir, '.omc', 'jev-delivery'))};\n` +
      `fs.mkdirSync(deliveryDir, { recursive: true });\n` +
      `const lock = g.dailyStatePath(configDir, logDir, 'daily.lock');\n` +
      `const keep = ${J(join(dir, 'keep.txt'))};\n` +
      `${setup}\n` +
      `let spawns = 0;\n` +
      `g.startDailyCheck(deliveryDir, configDir, logDir, {}, Date.now(), () => { spawns += 1; return { on() {}, unref() {} }; });\n` +
      `const isFile = fs.lstatSync(lock).isFile();\n` +
      `const asides = fs.readdirSync(deliveryDir).filter((name) => name.endsWith('.aside')).length;\n` +
      `const kept = fs.existsSync(keep) ? fs.readFileSync(keep, 'utf8') : null;\n` +
      `process.stdout.write(JSON.stringify({ spawns, isFile, text: isFile ? fs.readFileSync(lock, 'utf8') : null, asides, kept }));`
    );
  };

  it.skipIf(process.platform === 'win32')('a pipe at the lock is no check in progress: the check starts and the pipe is replaced by the claimed lock', () => {
    const run = runChild(dailyCheckIn(`cp.execFileSync('mkfifo', [lock]);`));
    expect(run.status, `the claim returns (a create or a read that waits for a pipe never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ spawns: 1, isFile: true, text: '', asides: 0, kept: null });
  });

  it.skipIf(process.platform === 'win32')('a directory at the lock is no check in progress: an empty one is removed and the check starts', () => {
    const run = runChild(dailyCheckIn(`fs.mkdirSync(lock);`));
    expect(run.status, `the claim returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ spawns: 1, isFile: true, text: '', asides: 0, kept: null });
  });

  it('a fresh regular lock holds the daily check back (control)', () => {
    const run = runChild(dailyCheckIn(`fs.writeFileSync(lock, 'held', 'utf8');`));
    expect(run.status, `the claim returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ spawns: 0, isFile: true, text: 'held', asides: 0, kept: null });
  });

  it.skipIf(process.platform === 'win32')('a directory with content at the lock is set aside, not removed: the check starts, and the content stays aside', () => {
    const run = runChild(dailyCheckIn(`fs.mkdirSync(lock); fs.writeFileSync(lock + '/inner.txt', 'x', 'utf8');`));
    expect(run.status, `the claim returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ spawns: 1, isFile: true, text: '', asides: 1, kept: null });
  });

  it.skipIf(process.platform === 'win32')('a link to a character device at the lock is no check in progress: the link is removed, the device is not touched, and the check starts', () => {
    const run = runChild(dailyCheckIn(`fs.symlinkSync('/dev/null', lock);`));
    expect(run.status, `the claim returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ spawns: 1, isFile: true, text: '', asides: 0, kept: null });
    expect(lstatSync('/dev/null').isCharacterDevice(), 'the device is still there').toBe(true);
  });

  it.skipIf(process.platform === 'win32')('a link at the lock is no check in progress: the link is removed, its target is not touched, and the check starts', () => {
    const run = runChild(dailyCheckIn(`fs.writeFileSync(keep, 'keep', 'utf8'); fs.symlinkSync(keep, lock);`));
    expect(run.status, `the claim returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ spawns: 1, isFile: true, text: '', asides: 0, kept: 'keep' });
  });

  it('a stale regular lock is reclaimed and the check starts (control for the reclaim path)', () => {
    const run = runChild(dailyCheckIn(`fs.writeFileSync(lock, 'old', 'utf8'); const old = new Date(Date.now() - 2 * 3_600_000); fs.utimesSync(lock, old, old);`));
    expect(run.status, `the claim returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ spawns: 1, isFile: true, text: '', asides: 0, kept: null });
  });
});

describe('jev-shadow: the sweep lock of the previous hour at a named pipe', () => {
  const previousLockOf = (marker: string): string => `${marker}.lock-${Math.floor(NOW / 3_600_000) - 1}`;

  it.skipIf(process.platform === 'win32')('a pipe there is no sweep lock: the sweep is not held back, and the pipe stays a pipe', () => {
    const marker = join(dir, 'sweep-marker');
    const fifo = previousLockOf(marker);
    execFileSync('mkfifo', [fifo]);
    const run = runChild(
      `const shadow = await import(${J(SHADOW_URL)});\n` +
        `process.stdout.write(JSON.stringify({ held: shadow.hasActivePreviousSweepLock(${J(marker)}, ${NOW}) }));`,
    );
    expect(run.status, `the check returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ held: false });
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it('a regular sweep lock of a live process holds the sweep back (control)', () => {
    const marker = join(dir, 'sweep-marker');
    const run = runChild(
      `const fs = await import('node:fs');\n` +
        `const shadow = await import(${J(SHADOW_URL)});\n` +
        `fs.writeFileSync(${J(previousLockOf(marker))}, String(process.pid));\n` +
        `process.stdout.write(JSON.stringify({ held: shadow.hasActivePreviousSweepLock(${J(marker)}, ${NOW}) }));`,
    );
    expect(run.status, `the check returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ held: true });
  });
});

describe('state-root: the .omc-workspace marker at a named pipe', () => {
  let workspace: string;
  let stateDir: string;

  beforeEach(() => {
    workspace = join(dir, 'workspace');
    stateDir = join(dir, 'state');
    mkdirSync(workspace);
  });

  it.skipIf(process.platform === 'win32')('esm: the root is named by the path when the marker is a pipe, and the pipe is not read', () => {
    execFileSync('mkfifo', [join(workspace, '.omc-workspace')]);
    const run = runChild(
      `const { resolveOmcStateRoot } = await import(${J(STATE_ROOT_URL)});\n` +
        `process.stdout.write(JSON.stringify(await resolveOmcStateRoot(${J(workspace)})));`,
      { OMC_STATE_DIR: stateDir },
    );
    expect(run.status, `the root is returned (a read that waits for a writer never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toBe(join(stateDir, pathIdentity(workspace)));
  });

  it('esm: a regular marker names the root by its identifier (control)', () => {
    writeFileSync(join(workspace, '.omc-workspace'), J({ id: 'alpha' }), 'utf8');
    const run = runChild(
      `const { resolveOmcStateRoot } = await import(${J(STATE_ROOT_URL)});\n` +
        `process.stdout.write(JSON.stringify(await resolveOmcStateRoot(${J(workspace)})));`,
      { OMC_STATE_DIR: stateDir },
    );
    expect(run.status, `the root is returned: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toBe(join(stateDir, idIdentity('alpha')));
  });

  it.skipIf(process.platform === 'win32')('esm, hook template copy: the root is named by the path when the marker is a pipe, and the pipe is not read', () => {
    execFileSync('mkfifo', [join(workspace, '.omc-workspace')]);
    const run = runChild(
      `const { resolveOmcStateRoot } = await import(${J(TEMPLATE_STATE_ROOT_URL)});\n` +
        `process.stdout.write(JSON.stringify(await resolveOmcStateRoot(${J(workspace)})));`,
      { OMC_STATE_DIR: stateDir },
    );
    expect(run.status, `the root is returned (a read that waits for a writer never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toBe(join(stateDir, pathIdentity(workspace)));
  });

  it('esm, hook template copy: a regular marker names the root by its identifier (control)', () => {
    writeFileSync(join(workspace, '.omc-workspace'), J({ id: 'alpha' }), 'utf8');
    const run = runChild(
      `const { resolveOmcStateRoot } = await import(${J(TEMPLATE_STATE_ROOT_URL)});\n` +
        `process.stdout.write(JSON.stringify(await resolveOmcStateRoot(${J(workspace)})));`,
      { OMC_STATE_DIR: stateDir },
    );
    expect(run.status, `the root is returned: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toBe(join(stateDir, idIdentity('alpha')));
  });

  it.skipIf(process.platform === 'win32')('cjs: the root is named by the path when the marker is a pipe, and the pipe is not read', () => {
    execFileSync('mkfifo', [join(workspace, '.omc-workspace')]);
    const run = runChild(
      `const { resolveOmcStateRoot } = require(${J(STATE_ROOT_CJS)});\n` +
        `resolveOmcStateRoot(${J(workspace)}).then((root) => process.stdout.write(JSON.stringify(root)));`,
      { OMC_STATE_DIR: stateDir },
      true,
    );
    expect(run.status, `the root is returned (a read that waits for a writer never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toBe(join(stateDir, pathIdentity(workspace)));
  });

  it('cjs: a regular marker names the root by its identifier (control)', () => {
    writeFileSync(join(workspace, '.omc-workspace'), J({ id: 'alpha' }), 'utf8');
    const run = runChild(
      `const { resolveOmcStateRoot } = require(${J(STATE_ROOT_CJS)});\n` +
        `resolveOmcStateRoot(${J(workspace)}).then((root) => process.stdout.write(JSON.stringify(root)));`,
      { OMC_STATE_DIR: stateDir },
      true,
    );
    expect(run.status, `the root is returned: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toBe(join(stateDir, idIdentity('alpha')));
  });
});

describe('hook and resolver log lines at a named pipe', () => {
  const logLines = (name: string): Array<Record<string, unknown>> =>
    readFileSync(join(dir, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

  const TASK_CALL = { tool_name: 'Task', tool_input: { subagent_type: 'general-purpose', prompt: 'a probe' } };
  const FORK_CALL = { tool_name: 'Task', tool_input: { subagent_type: 'fork', prompt: 'Continue the work.' } };
  const WRITE_CALL = { tool_name: 'Write', tool_input: { file_path: 'src/no-type.js' } };
  // parseJevEnv gives every Jev point off without TYPESAFE_API_KEY, so the fork-skip row needs a key. A fork call in shadow mode sends no request.
  const FORK_ENV = { OMC_JEV: 'model-routing:shadow', TYPESAFE_API_KEY: 'test-key' };

  /** The PreToolUse hook on stdin, with the agent-type deny mode on shadow and `env` added to its environment. By default a Task call with a general-purpose type: one agent-type line per call. */
  function runHook(call: Record<string, unknown> = TASK_CALL, env: Record<string, string> = {}): { status: number | null; detail: string } {
    const run = spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      encoding: 'utf8',
      input: J({ ...call, cwd: dir }),
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV_LOG_DIR: dir, OMC_AGENT_TYPE_DENY_MODE: 'shadow', ...env },
      timeout: CHILD_TIMEOUT_MS,
    });
    return { status: run.status, detail: run.error?.message ?? run.stderr };
  }

  /** One resolver judgment whose request fails: the judgment is degraded, and its shadow line is written. The resolver is TypeScript: the child loads tsx by name, from the repository root that is its working directory. */
  function runResolver(): { status: number | null; stdout: string; detail: string } {
    const script =
      `const { resolveJudgment } = await import(${J(RESOLVER_URL)});\n` +
      `const failing = async () => ({ ok: false, status: 503, json: async () => ({}) });\n` +
      `const result = await resolveJudgment({ point: 'model-routing', state: { prompt: 'hi' }, questions: { route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } } }, twin: () => 'sonnet', fetchFn: failing });\n` +
      `process.stdout.write(JSON.stringify({ mode: result.mode }));`;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: REPO,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: dir, OMC_JEV: 'model-routing', OMC_JEV_LOG_DIR: dir, TYPESAFE_API_KEY: 'test-key' },
      timeout: CHILD_TIMEOUT_MS,
    });
    return { status: run.status, stdout: run.stdout, detail: run.error?.message ?? run.stderr };
  }

  it.skipIf(process.platform === 'win32')('the hook ends with a pipe at its agent-type log, and the pipe stays a pipe', () => {
    const fifo = join(dir, 'agent-type.jsonl');
    execFileSync('mkfifo', [fifo]);
    const run = runHook();
    expect(run.status, `the hook ends (an append that waits for a reader never ends): ${run.detail}`).toBe(0);
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it('the hook appends its agent-type line to a regular log file (control)', () => {
    const run = runHook();
    expect(run.status, `the hook ends: ${run.detail}`).not.toBeNull();
    expect(logLines('agent-type.jsonl')).toEqual([
      expect.objectContaining({ point: 'agent-type', tool_name: 'Task', mode: 'shadow', decision: 'allow' }),
    ]);
  });

  it.skipIf(process.platform === 'win32')('the hook ends with a pipe at its plan-write-guard log, and the pipe stays a pipe', () => {
    const fifo = join(dir, 'plan-write-guard.jsonl');
    execFileSync('mkfifo', [fifo]);
    const run = runHook(WRITE_CALL, { OMC_PLANNER_WRITE_GUARD: '1' });
    expect(run.status, `the hook ends (an append that waits for a reader never ends): ${run.detail}`).toBe(0);
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it('the hook appends its plan-write-guard line to a regular log file (control)', () => {
    const run = runHook(WRITE_CALL, { OMC_PLANNER_WRITE_GUARD: '1' });
    expect(run.status, `the hook ends: ${run.detail}`).toBe(0);
    expect(logLines('plan-write-guard.jsonl')).toEqual([
      expect.objectContaining({ point: 'plan-write-guard', tool_name: 'Write', decision: 'allow', reason: 'no agent_type' }),
    ]);
  });

  it.skipIf(process.platform === 'win32')('the hook ends with a pipe at its fork-skip line in shadow.jsonl, and the pipe stays a pipe', () => {
    const fifo = join(dir, 'shadow.jsonl');
    execFileSync('mkfifo', [fifo]);
    const run = runHook(FORK_CALL, FORK_ENV);
    expect(run.status, `the hook ends (an append that waits for a reader never ends): ${run.detail}`).toBe(0);
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it('the hook appends its fork-skip line to a regular shadow log file (control)', () => {
    const run = runHook(FORK_CALL, FORK_ENV);
    expect(run.status, `the hook ends: ${run.detail}`).toBe(0);
    expect(logLines('shadow.jsonl')).toEqual([
      expect.objectContaining({ point: 'model-routing', subagent_type: 'fork', skipped: 'fork' }),
    ]);
  });

  it.skipIf(process.platform === 'win32')('the resolver returns its judgment with a pipe at its shadow log, and the pipe stays a pipe', () => {
    const fifo = join(dir, 'shadow.jsonl');
    execFileSync('mkfifo', [fifo]);
    const run = runResolver();
    expect(run.status, `the judgment returns (an append that waits for a reader never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ mode: 'degraded' });
    expect(lstatSync(fifo).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it('the resolver appends its shadow line to a regular log file (control)', () => {
    const run = runResolver();
    expect(run.status, `the judgment returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ mode: 'degraded' });
    expect(logLines('shadow.jsonl')).toEqual([expect.objectContaining({ point: 'model-routing', mode: 'degraded' })]);
  });
});

describe('jev-shadow: the sweep throttle marker replaced by a pipe after its check', () => {
  // The sweep runs when the marker is old. Its marker is checked twice before the update: the child replaces the marker with a pipe right
  // after the second check, and the update opens it without waiting (O_NONBLOCK). The update then fails at once, the child ends, and the
  // pipe stays a pipe. The judgment runs in active mode against a loopback endpoint without a key, so the resolver is refused at once and
  // no request leaves the machine. A regular marker that is old is the control: the sweep updates it, as before.
  const markerPath = (): string => join(dir, '.omc', 'state', '.jev-sweep-throttle');

  const recordIn = (replaceAfterSecondCheck: boolean): string =>
    `import fs from 'node:fs';\n` +
    `import { syncBuiltinESMExports } from 'node:module';\n` +
    `import { execFileSync } from 'node:child_process';\n` +
    (replaceAfterSecondCheck
      ? `const marker = ${J(markerPath())};\n` +
        `const lstat = fs.lstatSync;\n` +
        `let checks = 0;\n` +
        `fs.lstatSync = function (p, ...rest) { const stats = lstat.call(this, p, ...rest); if (String(p) === marker && (checks += 1) === 2) { fs.unlinkSync(marker); execFileSync('mkfifo', [marker]); } return stats; };\n` +
        `syncBuiltinESMExports();\n`
      : '') +
    `const shadow = await import(${J(SHADOW_URL)});\n` +
    `shadow.recordJevShadow({ point: 'model-routing', state: { prompt: 'hi' }, questions: { route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } } }, heuristic: 'sonnet' });\n` +
    `process.stdout.write(JSON.stringify({ done: true }));`;

  // A function: `dir` is set by beforeEach, after this describe body has run.
  const recordEnv = (): Record<string, string> => ({ HOME: dir, TMPDIR: dir, OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT: 'http://127.0.0.1:1', OMC_JEV_LOG_DIR: dir });

  const oldMarker = (): string => {
    const marker = markerPath();
    // The sweep refuses a $HOME/.omc or $HOME/.omc/state that the group can write (mode & 0o022). Under a 0002 umask mkdir
    // leaves 0o775, so both are made 0o700 by mkdir and then chmod, which does not depend on the umask.
    for (const sub of [join(dir, '.omc'), join(dir, '.omc', 'state')]) {
      mkdirSync(sub, { mode: 0o700 });
      chmodSync(sub, 0o700);
    }
    writeFileSync(marker, '', 'utf8');
    const old = new Date(Date.now() - 2 * 3_600_000);
    utimesSync(marker, old, old);
    return marker;
  };

  it.skipIf(process.platform === 'win32')('a marker replaced by a pipe before its update is refused at once: the child ends, and the pipe stays a pipe', () => {
    const marker = oldMarker();
    const run = runChild(recordIn(true), recordEnv());
    expect(run.status, `the judgment returns (an open that waits for a reader never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ done: true });
    expect(lstatSync(marker).isFIFO(), 'the pipe is not replaced by a file').toBe(true);
  });

  it('an old regular marker is updated by the sweep, as before (control)', () => {
    const marker = oldMarker();
    const run = runChild(recordIn(false), recordEnv());
    expect(run.status, `the judgment returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ done: true });
    expect(Date.now() - lstatSync(marker).mtimeMs, 'the marker is touched now').toBeLessThan(10 * 60_000);
  });
});
