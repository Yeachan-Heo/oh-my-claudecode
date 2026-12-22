import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SandboxError } from '../spi.js';

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'owner@example.invalid']);
  git(dir, ['config', 'user.name', 'owner']);
  writeFileSync(join(dir, 'a.txt'), 'original\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-q', '-m', 'init']);
}

export function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof SandboxError ? error.code : 'not-a-sandbox-error';
  }
  return undefined;
}

/** Runs `fn` with a fixed commit clock, so the same tree and parent give the same shadow commit. */
export function withFixedCommitClock(fn: () => void): void {
  const saved = { author: process.env.GIT_AUTHOR_DATE, committer: process.env.GIT_COMMITTER_DATE };
  process.env.GIT_AUTHOR_DATE = '1700000000 +0000';
  process.env.GIT_COMMITTER_DATE = '1700000000 +0000';
  try {
    fn();
  } finally {
    if (saved.author === undefined) delete process.env.GIT_AUTHOR_DATE;
    else process.env.GIT_AUTHOR_DATE = saved.author;
    if (saved.committer === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = saved.committer;
  }
}

/** Runs `run` with the file transport allowed, which git only honors from the config environment. */
export function withFileProtocol(run: () => void): void {
  const saved = {
    count: process.env.GIT_CONFIG_COUNT,
    key: process.env.GIT_CONFIG_KEY_0,
    value: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'protocol.file.allow';
  process.env.GIT_CONFIG_VALUE_0 = 'always';
  try {
    run();
  } finally {
    if (saved.count === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = saved.count;
    if (saved.key === undefined) delete process.env.GIT_CONFIG_KEY_0;
    else process.env.GIT_CONFIG_KEY_0 = saved.key;
    if (saved.value === undefined) delete process.env.GIT_CONFIG_VALUE_0;
    else process.env.GIT_CONFIG_VALUE_0 = saved.value;
  }
}

/** Adds a local submodule at `modsub`. */
export function withLocalSubmodule(repo: string, run: () => void): void {
  withFileProtocol(() => {
    const source = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-submodule-')));
    try {
      git(source, ['init', '-q']);
      git(source, ['config', 'user.email', 'owner@example.invalid']);
      git(source, ['config', 'user.name', 'owner']);
      writeFileSync(join(source, 's.txt'), 'submodule\n');
      git(source, ['add', 's.txt']);
      git(source, ['commit', '-q', '-m', 'init']);
      git(repo, ['submodule', 'add', '-q', source, 'modsub']);
      git(repo, ['commit', '-q', '-m', 'add submodule']);
      run();
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });
}

/** Adds a module and a nested module inside it, both at commits their origins never received. */
export function withNestedUnpushedSubmodule(repo: string, run: () => void): void {
  withFileProtocol(() => {
    const upstream = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-upstream-')));
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-subwork-')));
    const nestedUpstream = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-nestedup-')));
    const nestedWork = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-nestedwork-')));
    try {
      for (const [base, clone] of [
        [upstream, join(work, 'repo')],
        [nestedUpstream, join(nestedWork, 'repo')],
      ]) {
        git(base, ['init', '-q', '--bare', join(base, 'origin.git')]);
        git(base, ['clone', '-q', join(base, 'origin.git'), clone]);
      }
      const source = join(work, 'repo');
      git(source, ['config', 'user.email', 'owner@example.invalid']);
      git(source, ['config', 'user.name', 'owner']);
      writeFileSync(join(source, 's.txt'), 'pushed\n');
      git(source, ['add', 's.txt']);
      git(source, ['commit', '-q', '-m', 'init']);
      git(source, ['push', '-q', 'origin', 'HEAD']);
      const nested = join(nestedWork, 'repo');
      git(nested, ['config', 'user.email', 'owner@example.invalid']);
      git(nested, ['config', 'user.name', 'owner']);
      writeFileSync(join(nested, 'n.txt'), 'pushed\n');
      git(nested, ['add', 'n.txt']);
      git(nested, ['commit', '-q', '-m', 'init']);
      git(nested, ['push', '-q', 'origin', 'HEAD']);

      git(repo, ['submodule', 'add', '-q', join(upstream, 'origin.git'), 'modsub']);
      const module = join(repo, 'modsub');
      git(module, ['config', 'user.email', 'owner@example.invalid']);
      git(module, ['config', 'user.name', 'owner']);
      git(module, ['submodule', 'add', '-q', join(nestedUpstream, 'origin.git'), 'nested']);
      const inner = join(module, 'nested');
      git(inner, ['config', 'user.email', 'owner@example.invalid']);
      git(inner, ['config', 'user.name', 'owner']);
      writeFileSync(join(inner, 'local.txt'), 'nested unpushed\n');
      git(inner, ['add', 'local.txt']);
      git(inner, ['commit', '-q', '-m', 'local']);
      git(module, ['add', 'nested']);
      git(module, ['commit', '-q', '-m', 'advance nested']);
      git(repo, ['add', 'modsub']);
      git(repo, ['commit', '-q', '-m', 'advance submodule']);
      run();
    } finally {
      for (const dir of [upstream, work, nestedUpstream, nestedWork]) rmSync(dir, { recursive: true, force: true });
    }
  });
}

/** Adds a submodule whose current commit exists only in the parent's checkout: it is never pushed to its origin. */
export function withUnpushedSubmodule(repo: string, run: () => void): void {
  withFileProtocol(() => {
    const upstream = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-upstream-')));
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sandbox-subwork-')));
    try {
      git(upstream, ['init', '-q', '--bare', join(upstream, 'origin.git')]);
      git(work, ['clone', '-q', join(upstream, 'origin.git'), join(work, 'repo')]);
      const source = join(work, 'repo');
      git(source, ['config', 'user.email', 'owner@example.invalid']);
      git(source, ['config', 'user.name', 'owner']);
      writeFileSync(join(source, 's.txt'), 'pushed\n');
      git(source, ['add', 's.txt']);
      git(source, ['commit', '-q', '-m', 'init']);
      git(source, ['push', '-q', 'origin', 'HEAD']);

      git(repo, ['submodule', 'add', '-q', join(upstream, 'origin.git'), 'modsub']);
      const module = join(repo, 'modsub');
      git(module, ['config', 'user.email', 'owner@example.invalid']);
      git(module, ['config', 'user.name', 'owner']);
      writeFileSync(join(module, 'local.txt'), 'unpushed\n');
      git(module, ['add', 'local.txt']);
      git(module, ['commit', '-q', '-m', 'local']);
      git(repo, ['add', 'modsub']);
      git(repo, ['commit', '-q', '-m', 'advance submodule']);
      run();
    } finally {
      rmSync(upstream, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
}

