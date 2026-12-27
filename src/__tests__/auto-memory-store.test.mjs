// Store of the autonomous project memory (scripts/lib/auto-memory-store.mjs): the directory rule and the lease that keeps one
// rebuild at a time. The lease test starts two real processes at the same moment.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const STORE_URL = pathToFileURL(fileURLToPath(new URL('../../scripts/lib/auto-memory-store.mjs', import.meta.url))).href;
const OMC_ROOT = '/fake-omc-state';
let root;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'auto-memory-store-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// One child process that tries to take the lease and prints `acquired` or `busy`.
function acquireInChild(dir, owner) {
  const source = `import(${JSON.stringify(STORE_URL)}).then((m) => {
    process.stdout.write(m.acquireLease(${JSON.stringify(dir)}, ${JSON.stringify(owner)}) ? 'acquired' : 'busy');
  });`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`child exited ${code}`))));
  });
}

describe('auto memory store: directory rule', () => {
  it('uses one store per project directory, git or not, named by its name and the hash of its real path', async () => {
    const { autoMemoryDir } = await import(STORE_URL);
    mkdirSync(join(root, 'repo', '.git'), { recursive: true });
    const repo = autoMemoryDir(OMC_ROOT, join(root, 'repo'));
    expect(repo).toMatch(new RegExp(`^${join(OMC_ROOT, 'auto-memory')}/repo-[0-9a-f]{16}$`));

    const a = join(root, 'plain-a');
    const b = join(root, 'plain-b');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const storeA = autoMemoryDir(OMC_ROOT, a);
    const storeB = autoMemoryDir(OMC_ROOT, b);
    expect(storeA).not.toBe(storeB);
    expect(storeA).toMatch(new RegExp(`^${join(OMC_ROOT, 'auto-memory')}/plain-a-[0-9a-f]{16}$`));
  });

  it('keeps the directory of a project marker as the project memory root and a plain subdirectory as itself', async () => {
    const { projectMemoryRootOf } = await import(STORE_URL);
    mkdirSync(join(root, 'marked', 'src'), { recursive: true });
    writeFileSync(join(root, 'marked', 'package.json'), '{}');
    expect(projectMemoryRootOf(join(root, 'marked', 'src'))).toBe(join(root, 'marked'));
    mkdirSync(join(root, 'bare', 'src'), { recursive: true });
    expect(projectMemoryRootOf(join(root, 'bare', 'src'))).toBe(join(root, 'bare', 'src'));
  });
});

describe('auto memory store: lease', () => {
  it('lets exactly one of two simultaneous processes take the lease', async () => {
    const dir = join(root, 'lease-race');
    const results = await Promise.all([acquireInChild(dir, 'owner-a'), acquireInChild(dir, 'owner-b')]);
    expect(results.filter((r) => r === 'acquired')).toHaveLength(1);
    expect(results.filter((r) => r === 'busy')).toHaveLength(1);
  }, 60000);

  it('keeps a renewed lease busy after its first term has passed, and lets only its owner renew it', async () => {
    const { acquireLease, renewLease } = await import(STORE_URL);
    const dir = join(root, 'lease-renew');
    const start = Date.now();
    expect(acquireLease(dir, 'owner', start)).toBe(true);
    expect(renewLease(dir, 'owner', start + 9 * 60 * 1000)).toBe(true);
    expect(renewLease(dir, 'other', start + 9 * 60 * 1000)).toBe(false);
    // Eleven minutes after the first take: the first term is over, the renewed one is not.
    expect(acquireLease(dir, 'other', start + 11 * 60 * 1000)).toBe(false);
  });

  it('reports busy, and does not take or renew the lease, while a fresh lock directory is held by another caller', async () => {
    const { acquireLease, renewLease } = await import(STORE_URL);
    const dir = join(root, 'lease-fresh-lock');
    mkdirSync(join(dir, 'lease.lock'), { recursive: true });
    expect(acquireLease(dir, 'owner')).toBe(false);
    expect(existsSync(join(dir, 'lease.json'))).toBe(false);
    expect(renewLease(dir, 'owner')).toBe(false);
    // The held lock is the other caller's: it stays in place.
    expect(existsSync(join(dir, 'lease.lock'))).toBe(true);
  });

  it('reports busy while a fresh lock is held, even when the lease in the file is the caller\'s own', async () => {
    const { acquireLease, renewLease } = await import(STORE_URL);
    const dir = join(root, 'lease-fresh-lock-own');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'lease.json'), JSON.stringify({ owner: 'owner', expiresAt: Date.now() + 60 * 1000 }));
    mkdirSync(join(dir, 'lease.lock'), { recursive: true });
    expect(acquireLease(dir, 'owner')).toBe(false);
    expect(renewLease(dir, 'owner')).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'lease.json'), 'utf8')).owner).toBe('owner');
  });

  it('takes over an unreadable lease file and a lock left by a process that died', async () => {
    const { acquireLease } = await import(STORE_URL);
    const dir = join(root, 'lease-unreadable');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'lease.json'), 'not json');
    expect(acquireLease(dir, 'owner')).toBe(true);
    const stale = join(root, 'lease-stale-lock');
    mkdirSync(join(stale, 'lease.lock'), { recursive: true });
    const old = new Date(Date.now() - 60 * 1000);
    utimesSync(join(stale, 'lease.lock'), old, old);
    expect(acquireLease(stale, 'owner')).toBe(true);
  });

  it('gives the lease a term of 10 minutes, takes over a lease past its term, and releases only for its owner', async () => {
    const { acquireLease, releaseLease } = await import(STORE_URL);
    const dir = join(root, 'lease-expired');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'lease.json'), JSON.stringify({ owner: 'old', expiresAt: Date.now() - 1000 }));

    expect(acquireLease(dir, 'new')).toBe(true);
    const lease = JSON.parse(readFileSync(join(dir, 'lease.json'), 'utf8'));
    expect(lease.owner).toBe('new');
    expect(lease.expiresAt - Date.now()).toBeGreaterThan(9 * 60 * 1000);
    expect(acquireLease(dir, 'third')).toBe(false);

    releaseLease(dir, 'third');
    expect(existsSync(join(dir, 'lease.json'))).toBe(true);
    releaseLease(dir, 'new');
    expect(existsSync(join(dir, 'lease.json'))).toBe(false);
  });
});

describe('auto memory store: registry', () => {
  it('keeps the registry entries another rebuild wrote when this rebuild writes its own', async () => {
    const { readJobs, writeJobs } = await import(STORE_URL);
    const dir = join(root, 'jobs-merge');
    mkdirSync(dir, { recursive: true });
    writeJobs(dir, { a: { mtimeMs: 1, state: 'done', at: 1 } });
    writeJobs(dir, { b: { mtimeMs: 2, state: 'failed', at: 2 } });
    expect(Object.keys(readJobs(dir)).sort()).toEqual(['a', 'b']);
  });
});

describe('auto memory store: one store per project', () => {
  it('gives two sibling repositories under one workspace marker their own stores', async () => {
    const { autoMemoryDir } = await import(STORE_URL);
    const workspace = join(root, 'workspace');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(join(repoB, '.git'), { recursive: true });
    const omc = join(workspace, '.omc');
    expect(autoMemoryDir(omc, repoA)).not.toBe(autoMemoryDir(omc, repoB));
    expect(autoMemoryDir(omc, repoA).startsWith(join(omc, 'auto-memory', 'repo-a-'))).toBe(true);
  });
});
