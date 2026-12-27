import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The ESM resolver and its CJS mirror must refuse the same workspaces, so every case runs against both.
type Resolve = (directory: string) => Promise<string>;

async function resolvers(): Promise<Array<[string, Resolve]>> {
  const esm = await import('../../scripts/lib/state-root.mjs');
  const require = createRequire(import.meta.url);
  const cjs = require('../../scripts/lib/state-root.cjs') as { resolveOmcStateRoot: Resolve };
  return [
    ['mjs', esm.resolveOmcStateRoot as Resolve],
    ['cjs', cjs.resolveOmcStateRoot],
  ];
}

// Runs fn with the given variables set (undefined deletes one), then restores the previous values.
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const UNSET_STATE_ENV = { OMC_STATE_DIR: undefined, CLAUDE_PLUGIN_ROOT: undefined, OMC_DISABLE_MULTIREPO: undefined };

describe('state-root: workspace marker safety in the inline fallback', () => {
  it.skipIf(process.platform === 'win32')('refuses a marker in /tmp itself, whatever TMPDIR says', async () => {
    // The marker sits at the literal /tmp path, so this case writes it there and removes it afterwards.
    const marker = '/tmp/.omc-workspace';
    if (existsSync(marker)) throw new Error(`${marker} already exists; remove it so this case can create it`);
    const project = mkdtempSync(join('/tmp', 'omc-state-root-marker-'));
    const tempElsewhere = mkdtempSync(join(homedir(), 'omc-state-root-tmpdir-'));
    writeFileSync(marker, '{}');
    try {
      for (const [name, resolve] of await resolvers()) {
        const root = await withEnv({ ...UNSET_STATE_ENV, TMPDIR: tempElsewhere }, () => resolve(project));
        expect(root, name).toBe(join(homedir(), '.omc'));
      }
    } finally {
      unlinkSync(marker);
      rmSync(project, { recursive: true, force: true });
      rmSync(tempElsewhere, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('refuses a workspace reached through a link into a sensitive directory', async () => {
    const base = mkdtempSync(join(homedir(), 'omc-state-root-link-'));
    try {
      const real = join(base, '.config', 'ws');
      mkdirSync(real, { recursive: true });
      writeFileSync(join(real, '.omc-workspace'), '{}');
      symlinkSync(real, join(base, 'link'), 'dir');
      const project = join(base, 'link', 'sub');
      mkdirSync(project);
      for (const [name, resolve] of await resolvers()) {
        const root = await withEnv(UNSET_STATE_ENV, () => resolve(project));
        expect(root, name).toBe(join(homedir(), '.omc'));
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('honors a safe workspace marker under the home directory', async () => {
    // The marker sits in a project below HOME (a test directory), which is a safe workspace: its marker is honored.
    const base = mkdtempSync(join(homedir(), 'omc-state-root-home-'));
    const home = join(base, 'home');
    const project = join(home, 'projects', 'app');
    mkdirSync(join(project, 'src'), { recursive: true });
    writeFileSync(join(project, '.omc-workspace'), '{}');
    try {
      for (const [name, resolve] of await resolvers()) {
        const root = await withEnv({ ...UNSET_STATE_ENV, HOME: home, USERPROFILE: home, TMPDIR: join(base, 'tmp') }, () => resolve(join(project, 'src')));
        expect(root, name).toBe(join(project, '.omc'));
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('refuses a lexically safe link in a custom TMPDIR that resolves into .config', async () => {
    // The link sits outside TMPDIR: a link under TMPDIR is refused by its lexical path alone, which would hide the realpath step.
    const base = mkdtempSync(join(homedir(), 'omc-state-root-canon-'));
    const home = join(base, 'home');
    const tmp = join(base, 'tmp');
    const work = join(base, 'work');
    const real = join(home, '.config', 'ws');
    mkdirSync(real, { recursive: true });
    mkdirSync(tmp);
    mkdirSync(work);
    writeFileSync(join(real, '.omc-workspace'), '{}');
    symlinkSync(real, join(work, 'ws-link'), 'dir');
    const project = join(work, 'ws-link', 'sub');
    mkdirSync(project);
    try {
      for (const [name, resolve] of await resolvers()) {
        const root = await withEnv({ ...UNSET_STATE_ENV, HOME: home, USERPROFILE: home, TMPDIR: tmp }, () => resolve(project));
        expect(root, name).toBe(join(home, '.omc'));
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('state-root: projectRootOf from a subdirectory of a repository', () => {
  it('returns the repository root as text, not an object', async () => {
    const { projectRootOf } = await import('../../scripts/lib/state-root.mjs');
    const { execFileSync } = await import('node:child_process');
    const { realpathSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'state-root-repo-')));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const sub = join(repo, 'src', 'deep');
      mkdirSync(sub, { recursive: true });
      expect(projectRootOf(sub)).toBe(repo);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
