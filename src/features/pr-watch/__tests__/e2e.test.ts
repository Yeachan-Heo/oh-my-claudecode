import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prWatchCommand } from '../../../cli/commands/pr-watch.js';
import { prWatchDaemonStatus, startPrWatchDaemon, stopPrWatchDaemon } from '../daemon.js';
import { readRecord, prWatchRoot } from '../store.js';

// The daemon child runs the compiled module, so this suite needs `npm run build` first (the omc-pliki build=true run).
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DIST_DAEMON = join(REPO_ROOT, 'dist', 'features', 'pr-watch', 'daemon.js');
const DIST_STORE = join(REPO_ROOT, 'dist', 'features', 'pr-watch', 'store.js');
const URL_12 = 'https://github.com/acme/app/pull/12';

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
  'api rate_limit': { code: 0, stdout: JSON.stringify({ resources: { core: { remaining: 4000 }, graphql: { remaining: 4000 } } }) },
  'api repos/': { code: 0, stdout: '[]' },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  it('add, daemon start and one cycle leave a ci_failure pending for the PR', async () => {
    await prWatchCommand().parseAsync(['add', '12', '--session', 's1'], { from: 'user' });
    expect(readRecord('acme', 'app', 12)?.binding).toMatchObject({ cwd: process.cwd(), sessionId: 's1' });

    const started = startPrWatchDaemon(prWatchRoot(), {
      ...process.env,
      OMC_PR_WATCH_CYCLE_MS: '200',
    }, { modulePath: DIST_DAEMON });
    expect(started.success).toBe(true);

    let pending: unknown[] = [];
    for (let i = 0; i < 100 && pending.length === 0; i += 1) {
      await sleep(200);
      pending = readRecord('acme', 'app', 12)?.pending ?? [];
    }
    expect(JSON.stringify(pending)).toContain('ci_failure');
    expect(prWatchDaemonStatus(prWatchRoot()).running).toBe(true);
    expect(stopPrWatchDaemon(prWatchRoot()).success).toBe(true);
  }, 60_000);

  it('two processes claiming the same pending events deliver them once', async () => {
    const claimer = `import(${JSON.stringify(DIST_STORE)}).then((m) => {
      const events = m.claimPending(process.argv[1], 's1', process.argv[2]);
      process.stdout.write(String(events.length));
    });`;
    const run = (): Promise<number> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', claimer, process.cwd(), prWatchRoot()], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(Number(out)));
    });
    const before = readRecord('acme', 'app', 12)?.pending.length ?? 0;
    const counts = await Promise.all([run(), run()]);
    expect(counts.reduce((sum, n) => sum + n, 0)).toBe(before);
    expect(readRecord('acme', 'app', 12)?.pending).toEqual([]);
  }, 60_000);

  it('two processes appending at once keep every event', async () => {
    const appender = `import(${JSON.stringify(DIST_STORE)}).then((m) => {
      for (let i = 0; i < 50; i += 1) {
        m.mutateRecord('acme', 'app', 12, (rec) => { rec.pending.push({ kind: 'comments', key: process.argv[1] + i, summary: 'x' }); });
      }
    });`;
    const run = (tag: string): Promise<void> => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', appender, tag], { stdio: 'ignore' });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`appender exited ${code}`))));
    });
    await Promise.all([run('a'), run('b')]);
    expect(readRecord('acme', 'app', 12)?.pending).toHaveLength(100);
  }, 60_000);
});
