import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prWatchCommand } from '../../../cli/commands/pr-watch.js';
import { prWatchDaemonStatus, startPrWatchDaemon, stopPrWatchDaemon } from '../daemon.js';
import { readRecord, prWatchRoot, type PrKey } from '../store.js';

// The daemon child runs the compiled module, so this suite needs `npm run build` first (the omc-pliki build=true run).
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DIST_DAEMON = join(REPO_ROOT, 'dist', 'features', 'pr-watch', 'daemon.js');
const DIST_STORE = join(REPO_ROOT, 'dist', 'features', 'pr-watch', 'store.js');
const URL_12 = 'https://github.com/acme/app/pull/12';
const GITHUB_12: PrKey = { host: 'github.com', owner: 'acme', repo: 'app', number: 12 };

// A fake gh on PATH: answers by argument prefix from map.json next to bin/ (the daemon env does not carry test variables).
const FAKE_GH = `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const map = JSON.parse(readFileSync(join(__dirname, '..', 'map.json'), 'utf8'));
const joined = process.argv.slice(2).join(' ');
const key = Object.keys(map).find((prefix) => joined.startsWith(prefix));
if (key === undefined) { process.stderr.write('unexpected gh call: ' + joined); process.exit(9); }
process.stdout.write(map[key].stdout ?? '');
process.stderr.write(map[key].stderr ?? '');
process.exit(map[key].code ?? 0);
`;

const RESPONSES = {
  'pr view 12 ': { code: 0, stdout: JSON.stringify({ url: URL_12 }) },
  'pr view https://': {
    code: 0,
    stdout: JSON.stringify({ state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE', reviewDecision: '', headRefOid: 'abc123' }),
  },
  'pr checks https://': { code: 0, stdout: JSON.stringify([{ name: 'build', bucket: 'fail' }]) },
  'api --hostname github.com rate_limit': { code: 0, stdout: JSON.stringify({ resources: { core: { remaining: 4000 }, graphql: { remaining: 4000 } } }) },
  'api --hostname github.com repos/': { code: 0, stdout: '[]' },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves once the process is gone: SIGTERM returns before the daemon has exited. */
async function waitForExit(pid: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await sleep(25);
  }
  throw new Error(`pr-watch daemon ${pid} is still running after SIGTERM`);
}

describe('pr-watch end to end', () => {
  let work: string;
  let home: string;
  const saved = { PATH: process.env.PATH, OMC_HOME: process.env.OMC_HOME, OMC_PR_WATCH: process.env.OMC_PR_WATCH };

  beforeAll(() => {
    if (!existsSync(DIST_DAEMON) || !existsSync(DIST_STORE)) {
      throw new Error('dist/features/pr-watch is missing; build dist first: npm run build');
    }
    work = mkdtempSync(join(tmpdir(), 'pr-watch-e2e-'));
    home = join(work, 'home');
    mkdirSync(join(work, 'bin'), { recursive: true });
    writeFileSync(join(work, 'bin', 'gh'), FAKE_GH);
    chmodSync(join(work, 'bin', 'gh'), 0o755);
    writeFileSync(join(work, 'map.json'), JSON.stringify(RESPONSES));
    process.env.PATH = `${join(work, 'bin')}:${saved.PATH ?? ''}`;
    process.env.OMC_HOME = home;
    process.env.OMC_PR_WATCH = '1';
  });

  afterAll(() => {
    stopPrWatchDaemon(prWatchRoot());
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(work, { recursive: true, force: true });
  });

  it('a started daemon picks up a PR added afterwards and leaves a ci_failure pending', async () => {
    const started = startPrWatchDaemon(prWatchRoot(), { ...process.env, OMC_PR_WATCH_CYCLE_MS: '200' }, { modulePath: DIST_DAEMON });
    expect(started.success).toBe(true);
    // The daemon is running, so add does not start a second one.
    await prWatchCommand().parseAsync(['add', '12', '--session', 's1'], { from: 'user' });
    expect(readRecord(GITHUB_12, prWatchRoot())?.binding).toMatchObject({ cwd: process.cwd(), sessionId: 's1' });

    let pending: unknown[] = [];
    for (let i = 0; i < 100 && pending.length === 0; i += 1) {
      await sleep(200);
      pending = readRecord(GITHUB_12, prWatchRoot())?.pending ?? [];
    }
    expect(JSON.stringify(pending)).toContain('ci_failure');
    expect(prWatchDaemonStatus(prWatchRoot()).running).toBe(true);
    const stopped = stopPrWatchDaemon(prWatchRoot());
    expect(stopped.success).toBe(true);
    if (stopped.pid === undefined) throw new Error(`no daemon pid to wait for: ${stopped.message}`);
    await waitForExit(stopped.pid);
  }, 60_000);

  it('two processes claiming the same pending events deliver them once', async () => {
    // Both children read the pending events, then wait on the record lock, which this test holds until both have read.
    const lock = `${join(prWatchRoot(), 'github.com__acme__app__12.json')}.lock`;
    const claimer = `import(${JSON.stringify(DIST_STORE)}).then((m) => {
      const cwd = process.argv[1];
      const root = process.argv[2];
      const seen = m.peekPending(cwd, 's1', root).length;
      process.stdout.write('ready ' + seen + '\\n');
      const events = m.claimPending(cwd, 's1', root);
      process.stdout.write('took ' + events.length + '\\n');
    });`;
    const start = (): { ready: Promise<void>; took: Promise<number> } => {
      const child = spawn(process.execPath, ['-e', claimer, process.cwd(), prWatchRoot()], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      let markReady: () => void = () => {};
      const ready = new Promise<void>((resolve) => { markReady = resolve; });
      const took = new Promise<number>((resolve, reject) => {
        child.stdout.on('data', (chunk) => {
          out += chunk;
          if (out.includes('ready')) markReady();
        });
        child.on('error', reject);
        child.on('close', () => {
          const match = /took (\d+)/.exec(out);
          if (match) resolve(Number(match[1]));
          else reject(new Error(`claimer printed no count: ${out}`));
        });
      });
      return { ready, took };
    };
    const before = readRecord(GITHUB_12, prWatchRoot())?.pending.length ?? 0;
    expect(before).toBeGreaterThan(0);
    // The daemon is gone, so a lock it was killed while holding is not live; remove it before taking the lock here.
    rmSync(lock, { force: true });
    writeFileSync(lock, '', { flag: 'wx' });
    let counts: number[] = [];
    try {
      const a = start();
      const b = start();
      await Promise.all([a.ready, b.ready]);
      await sleep(300);
      rmSync(lock, { force: true });
      counts = await Promise.all([a.took, b.took]);
    } finally {
      rmSync(lock, { force: true });
    }
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(before);
    expect(readRecord(GITHUB_12, prWatchRoot())?.pending).toEqual([]);
  }, 60_000);

  it('two processes appending at once keep every event', async () => {
    const appender = `import(${JSON.stringify(DIST_STORE)}).then((m) => {
      for (let i = 0; i < 50; i += 1) {
        m.mutateRecord({ host: 'github.com', owner: 'acme', repo: 'app', number: 12 }, (rec) => { rec.pending.push({ kind: 'comments', key: process.argv[1] + i, summary: 'x' }); });
      }
    });`;
    const run = (tag: string): Promise<void> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', appender, tag], { stdio: 'ignore' });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`appender exited ${code}`))));
    });
    await Promise.all([run('a'), run('b')]);
    expect(readRecord(GITHUB_12, prWatchRoot())?.pending).toHaveLength(100);
  }, 60_000);
});
