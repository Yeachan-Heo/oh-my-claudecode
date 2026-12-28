import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git, useMergeFixture } from './helpers/merge-fixture.js';
import { createPostMergeSuppressedHookDir } from '../merge-coordinator.js';

function sqQuote(text: string): string {
  return `'${text.replace(/['!]/g, char => (char === "'" ? "'\\''" : "'\\!'"))}'`;
}

function oldParameter(key: string, value: string): string {
  return sqQuote(`${key}=${value}`);
}

function newParameter(key: string, value: string): string {
  return `${sqQuote(key)}=${sqQuote(value)}`;
}

describe('auto-merge suppressed hook wrapper', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function installLegacyConfigShim(repoRoot: string): string {
    const shimDir = join(repoRoot, '..', 'legacy-config-shim');
    mkdirSync(shimDir);
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).stdout.trim();
    const script = join(shimDir, 'legacy-git.cjs');
    writeFileSync(script, [
      "const { spawnSync } = require('node:child_process');",
      'const [realGit, ...args] = process.argv.slice(2);',
      'function sq(text) {',
      "  return `'${text.replace(/['!]/g, ch => (ch === \"'\" ? \"'\\\\''\" : \"'\\\\!'\"))}'`;",
      '}',
      'const env = { ...process.env };',
      'const kept = [];',
      'const parameters = [];',
      'for (let index = 0; index < args.length; index += 1) {',
      "  if (args[index] === '-c' && index + 1 < args.length && args[index + 1].includes('=')) {",
      '    parameters.push(sq(args[index + 1]));',
      '    index += 1;',
      '    continue;',
      '  }',
      '  kept.push(args[index]);',
      '}',
      'if (parameters.length > 0) {',
      "  env.GIT_CONFIG_PARAMETERS = [env.GIT_CONFIG_PARAMETERS, ...parameters].filter(Boolean).join(' ');",
      '}',
      "const result = spawnSync(realGit, kept, { stdio: 'inherit', env, timeout: 10000 });",
      'if (result.error) {',
      '  process.stderr.write(String(result.error) + "\\n");',
      '  process.exit(1);',
      '}',
      'process.exit(result.status === null ? 1 : result.status);',
      '',
    ].join('\n'));
    const shim = join(shimDir, 'git');
    writeFileSync(shim, [
      '#!/bin/sh',
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(realGit)} "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    return shimDir;
  }

  it('runs the real hook once when Git exports the wrapper override in the old GIT_CONFIG_PARAMETERS encoding', async () => {
    const { repoRoot } = config;
    const hooks = join(repoRoot, 'fixture-hooks');
    const log = join(repoRoot, '..', 'legacy-hook.log');
    const corePath = join(repoRoot, '..', 'legacy-core-hooks-path');
    const userName = join(repoRoot, '..', 'legacy-user-name');
    const hook = installGitHook('pre-merge-commit', [
      `echo call >> ${JSON.stringify(log)}`,
      `git config --get core.hooksPath > ${JSON.stringify(corePath)}`,
      `git config --get user.name > ${JSON.stringify(userName)}`,
    ].join('\n'));
    expect(hook.startsWith(hooks)).toBe(true);
    const policy = join(repoRoot, '.git', 'leader-policy');
    git(repoRoot, 'config', `includeIf.onbranch:${config.leaderBranch}.path`, policy);
    git(repoRoot, 'config', '--file', policy, 'user.name', 'Leader User');
    const shimDir = installLegacyConfigShim(repoRoot);
    vi.stubEnv('PATH', `${shimDir}:${process.env.PATH ?? ''}`);

    const handle = await start();
    await handle.registerWorker('worker-1');
    const sha = await fixture.commitFile('worker-1', 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(readFileSync(log, 'utf-8').trim().split('\n')).toEqual(['call']);
    expect(readFileSync(corePath, 'utf-8').trim()).toBe(hooks);
    expect(readFileSync(userName, 'utf-8').trim()).toBe('Leader User');
  }, 20000);

  it.each(['new', 'old'])(
    'drops only its own override with %s encoding when the temporary path contains spaces, a quote and a bang',
    encoding => {
      const { repoRoot } = config;
      const originalTmp = process.env.TMPDIR;
      const base = mkdtempSync(join(tmpdir(), 'omc-hook-value-'));
      const customTmp = join(base, "tmp dir ' with !");
      mkdirSync(customTmp);
      const realHooks = join(repoRoot, '..', 'real-hooks');
      mkdirSync(realHooks);
      const mark = join(repoRoot, '..', 'wrapper-encoded-mark');
      const seen = join(repoRoot, '..', 'wrapper-encoded-seen');
      const realHook = join(realHooks, 'pre-merge-commit');
      writeFileSync(realHook, [
        '#!/bin/sh',
        `printf '%s\\n' "$1" > ${JSON.stringify(mark)}`,
        `git config --get outer.setting > ${JSON.stringify(seen)}`,
        '',
      ].join('\n'), { mode: 0o755 });
      git(repoRoot, 'config', 'core.hooksPath', realHooks);
      let hooksDir: string | undefined;
      try {
        process.env.TMPDIR = customTmp;
        hooksDir = createPostMergeSuppressedHookDir();
        expect(hooksDir.startsWith(customTmp)).toBe(true);
        const override = encoding === 'old'
          ? oldParameter('core.hooksPath', hooksDir)
          : newParameter('core.hooksPath', hooksDir);
        const other = oldParameter('outer.setting', 'keep me');
        const wrapper = join(hooksDir, 'pre-merge-commit');
        const result = spawnSync('sh', [wrapper, 'arg-one'], {
          cwd: repoRoot,
          encoding: 'utf-8',
          timeout: 5000,
          env: { ...process.env, GIT_CONFIG_PARAMETERS: `${other} ${override}` },
        });
        expect(result.status).toBe(0);
        expect(readFileSync(mark, 'utf-8')).toBe('arg-one\n');
        expect(readFileSync(seen, 'utf-8').trim()).toBe('keep me');
      } finally {
        if (originalTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = originalTmp;
        if (hooksDir) rmSync(hooksDir, { recursive: true, force: true });
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it.each(['pre-merge-commit', 'pre-commit'])(
    'refuses to exec a wrapper from its own directory and names the hook (%s)',
    hookName => {
      const { repoRoot } = config;
      const hooksDir = createPostMergeSuppressedHookDir();
      try {
        git(repoRoot, 'config', 'core.hooksPath', hooksDir);
        const wrapper = join(hooksDir, hookName);
        const result = spawnSync('sh', [wrapper], {
          cwd: repoRoot,
          encoding: 'utf-8',
          timeout: 5000,
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(hookName);
        expect(result.stderr).toContain('refusing');
      } finally {
        rmSync(hooksDir, { recursive: true, force: true });
      }
    },
  );
});
