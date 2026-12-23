import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBackgroundBuild } from '../background.js';
import { takeBuildLock } from '../build-lock.js';
import { readAutoBuildError, semanticIndexDbPath } from '../store.js';

// A file system without hard links: linkSync fails for every lock.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    linkSync: vi.fn(() => {
      throw Object.assign(new Error('hard links are not supported'), { code: 'EPERM' });
    }),
  };
});

let projectRoot = '';

vi.mock('../../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/worktree-paths.js')>('../../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => projectRoot) };
});

const ENABLED = { OMC_SEMANTIC_INDEX: '1', OMC_SEMANTIC_MODEL: 'fake-embed', OMC_SEMANTIC_BASE_URL: 'http://127.0.0.1:1' };
let dir = '';
let savedStateDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-semantic-lock-'));
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(dir, 'omc-state');
  projectRoot = join(dir, 'project');
  mkdirSync(projectRoot, { recursive: true });
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('build lock without hard links', () => {
  it('takes the lock with an exclusive write, and a second taker gets null while the first holds it', () => {
    const dbPath = join(dir, 'state', 'index.db');
    const lock = join(dirname(dbPath), 'build.lock');
    const release = takeBuildLock(dbPath);

    expect(release).not.toBeNull();
    expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
    expect(takeBuildLock(dbPath)).toBeNull();
    release?.();
    expect(existsSync(lock)).toBe(false);
  });

  it('records the error when the build lock cannot be taken', async () => {
    const dbPath = semanticIndexDbPath(projectRoot);
    mkdirSync(join(dirname(dbPath), 'build.lock'), { recursive: true });

    await expect(runBackgroundBuild(projectRoot, ENABLED)).rejects.toThrow();
    expect(readAutoBuildError(dbPath)).not.toBeNull();
  });
});
