// Store of the autonomous project memory (scripts/lib/auto-memory-store.mjs): the directory rule and the lease that keeps one
// rebuild at a time. The lease test starts two real processes at the same moment.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  it('uses one store per git repository and one store per directory without git, named by its real path', async () => {
    const { autoMemoryDir } = await import(STORE_URL);
    mkdirSync(join(root, 'repo', '.git'), { recursive: true });
    mkdirSync(join(root, 'repo', 'sub'), { recursive: true });
    expect(autoMemoryDir(OMC_ROOT, join(root, 'repo'))).toBe(join(OMC_ROOT, 'auto-memory'));
    expect(autoMemoryDir(OMC_ROOT, join(root, 'repo', 'sub'))).toBe(join(OMC_ROOT, 'auto-memory'));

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
