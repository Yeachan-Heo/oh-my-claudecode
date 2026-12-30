import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// run.cjs gives the Worker of a trusted hook and the child of any other hook NODE_COMPILE_CACHE=<home>/.omc/compile-cache, unless the
// user set NODE_COMPILE_CACHE or NODE_DISABLE_COMPILE_CACHE. Under the hook integrity check (OMC_HOOK_INTEGRITY=warn or enforce) the
// hook gets NODE_DISABLE_COMPILE_CACHE=1 instead, even when the user set a cache. Node reads the variables from 22.1 on; Node 20
// ignores them. Each test runs a plugin copy in a temp dir, with HOME and the state directories inside it, so the real home is never
// written.

const REPO_ROOT = join(__dirname, '..', '..');
const RUN_CJS_SOURCE = join(REPO_ROOT, 'scripts', 'run.cjs');
const WINDOWS_SEARCH_SOURCE = join(REPO_ROOT, 'scripts', 'lib', 'windows-search.cjs');
const HOOK_TIMEOUT_SOURCE = join(REPO_ROOT, 'scripts', 'lib', 'hook-timeout.cjs');

// The Node that runs this test: does it read NODE_COMPILE_CACHE (22.1 and later)?
const [NODE_MAJOR, NODE_MINOR] = process.versions.node.split('.').map(Number);
const READS_COMPILE_CACHE = NODE_MAJOR > 22 || (NODE_MAJOR === 22 && NODE_MINOR >= 1);

const runner = (script: string) => ({
  type: 'command',
  command: 'node',
  timeout: 10,
  args: ['${CLAUDE_PLUGIN_ROOT}/scripts/run.cjs', `\${CLAUDE_PLUGIN_ROOT}/scripts/${script}`],
});
// pre-tool-enforcer.mjs is a trusted Worker hook (PreToolUse); ok-hook.mjs is not, so it runs as a child.
const HOOKS = {
  PreToolUse: [{ matcher: '*', hooks: [runner('pre-tool-enforcer.mjs')] }],
  Stop: [{ hooks: [runner('ok-hook.mjs')] }],
};
// Each hook prints the two compile-cache variables it sees, as JSON; `unset` when the variable is absent.
const SHOW_CACHE_ENV = "process.stdout.write(JSON.stringify({ cache: process.env.NODE_COMPILE_CACHE ?? 'unset', disable: process.env.NODE_DISABLE_COMPILE_CACHE ?? 'unset' }));\n";
const SCRIPTS: Record<string, string> = {
  'pre-tool-enforcer.mjs': SHOW_CACHE_ENV,
  'ok-hook.mjs': SHOW_CACHE_ENV,
};

// The checker (scripts/lib/hook-integrity.mjs, the gate child of run.cjs under warn and enforce) and the relative modules it imports.
const CHECKER_SOURCE = join(REPO_ROOT, 'scripts', 'lib', 'hook-integrity.mjs');

function copyWithRelativeImports(source: string, target: string, copied: Set<string>) {
  if (copied.has(source)) return;
  copied.add(source);
  mkdirSync(join(target, '..'), { recursive: true });
  copyFileSync(source, target);
  for (const match of readFileSync(source, 'utf8').matchAll(/from '(\.\/[^']+)'/g)) {
    copyWithRelativeImports(join(source, '..', match[1]), join(target, '..', match[1]), copied);
  }
}

function makePlugin(root: string): string {
  const dir = join(root, 'plugin');
  mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
  mkdirSync(join(dir, 'hooks'));
  copyFileSync(RUN_CJS_SOURCE, join(dir, 'scripts', 'run.cjs'));
  copyFileSync(WINDOWS_SEARCH_SOURCE, join(dir, 'scripts', 'lib', 'windows-search.cjs'));
  copyFileSync(HOOK_TIMEOUT_SOURCE, join(dir, 'scripts', 'lib', 'hook-timeout.cjs'));
  copyWithRelativeImports(CHECKER_SOURCE, join(dir, 'scripts', 'lib', 'hook-integrity.mjs'), new Set());
  writeFileSync(join(dir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: HOOKS }));
  for (const [file, text] of Object.entries(SCRIPTS)) writeFileSync(join(dir, 'scripts', file), text);
  return dir;
}

function countFiles(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length;
}

describe('run.cjs compile cache for hooks (NODE_COMPILE_CACHE)', () => {
  let root: string;
  let home: string;
  let plugin: string;
  let cacheDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-run-compile-cache-'));
    home = join(root, 'home');
    mkdirSync(home);
    plugin = makePlugin(root);
    cacheDir = join(home, '.omc', 'compile-cache');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // One run.cjs call as Claude Code makes it. The environment is built from scratch, so a variable of the test runner
  // (NODE_COMPILE_CACHE and the integrity switch included) never reaches the hook unless the test sets it.
  function runRaw(args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, [join(plugin, 'scripts', 'run.cjs'), ...args], {
      encoding: 'utf8',
      input: '',
      timeout: 20000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        OMC_STATE_DIR: join(root, 'state'),
        OMC_JEV_LOG_DIR: join(root, 'logs'),
        CLAUDE_PLUGIN_ROOT: plugin,
        ...env,
      },
    });
  }

  function runHook(script: string, env: Record<string, string> = {}) {
    const r = runRaw([join(plugin, 'scripts', script)], env);
    const seen = r.status === 0 ? (JSON.parse(r.stdout) as { cache: string; disable: string }) : null;
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, seen };
  }

  it('a Worker hook gets the cache directory under ~/.omc and writes its modules there', () => {
    const run = runHook('pre-tool-enforcer.mjs');
    expect(run.status).toBe(0);
    expect(run.seen).toEqual({ cache: cacheDir, disable: 'unset' });
    expect(run.stderr).toBe('');
    if (READS_COMPILE_CACHE) expect(countFiles(cacheDir)).toBeGreaterThan(0);
    else expect(existsSync(cacheDir)).toBe(false);
  });

  it('a hook run as a child gets the same cache directory', () => {
    const run = runHook('ok-hook.mjs');
    expect(run.status).toBe(0);
    expect(run.seen).toEqual({ cache: cacheDir, disable: 'unset' });
    expect(run.stderr).toBe('');
    if (READS_COMPILE_CACHE) expect(countFiles(cacheDir)).toBeGreaterThan(0);
    else expect(existsSync(cacheDir)).toBe(false);
  });

  it('a NODE_COMPILE_CACHE the user set is kept, and the OMC directory is not used', () => {
    const userCache = join(root, 'user-cache');
    const run = runHook('pre-tool-enforcer.mjs', { NODE_COMPILE_CACHE: userCache });
    expect(run.status).toBe(0);
    expect(run.seen).toEqual({ cache: userCache, disable: 'unset' });
    expect(existsSync(cacheDir)).toBe(false);
    if (READS_COMPILE_CACHE) expect(countFiles(userCache)).toBeGreaterThan(0);
    else expect(existsSync(userCache)).toBe(false);
  });

  it('a NODE_DISABLE_COMPILE_CACHE set by the user keeps the cache off', () => {
    const run = runHook('pre-tool-enforcer.mjs', { NODE_DISABLE_COMPILE_CACHE: '1' });
    expect(run.status).toBe(0);
    expect(run.seen).toEqual({ cache: 'unset', disable: '1' });
    expect(existsSync(cacheDir)).toBe(false);
  });

  it('a cache directory that cannot be created changes neither the output nor stderr', () => {
    // A regular file where the ~/.omc directory should be: Node cannot create the cache directory under it.
    writeFileSync(join(home, '.omc'), 'not a directory');
    const blocked = runHook('pre-tool-enforcer.mjs');
    const control = runHook('pre-tool-enforcer.mjs', { NODE_DISABLE_COMPILE_CACHE: '1' });
    expect(blocked.status).toBe(0);
    expect(blocked.stderr).toBe('');
    expect(blocked.seen).toEqual({ cache: cacheDir, disable: 'unset' });
    expect(control.seen).toEqual({ cache: 'unset', disable: '1' });
    expect(readdirSync(home)).toEqual(['.omc']);
  });

  describe('under the hook integrity check', () => {
    // Off or unset: the cache is on, as above. Any other value is not a mode of the check and leaves the cache on too.
    it.each([[undefined], ['off'], ['']])('OMC_HOOK_INTEGRITY=%s: the hook gets the cache directory', (value) => {
      const env: Record<string, string> = value === undefined ? {} : { OMC_HOOK_INTEGRITY: value };
      const run = runHook('ok-hook.mjs', env);
      expect(run.status).toBe(0);
      expect(run.seen).toEqual({ cache: cacheDir, disable: 'unset' });
    });

    it.each(['warn', 'enforce'])('OMC_HOOK_INTEGRITY=%s: the hook gets NODE_DISABLE_COMPILE_CACHE=1 and no cache directory', (mode) => {
      const worker = runHook('pre-tool-enforcer.mjs', { OMC_HOOK_INTEGRITY: mode });
      const child = runHook('ok-hook.mjs', { OMC_HOOK_INTEGRITY: mode });
      for (const run of [worker, child]) {
        expect(run.status).toBe(0);
        expect(run.seen).toEqual({ cache: 'unset', disable: '1' });
        expect(run.stderr).toBe('');
      }
      expect(existsSync(cacheDir)).toBe(false);
    });

    // run.cjs itself is started with the user's NODE_COMPILE_CACHE and writes its own compiled code there (Claude Code starts it with the
    // user's environment, and run.cjs cannot change that). So the files in the user's directory are compared with those of run.cjs run
    // alone: under the check the hook adds none, and without the check the same hook adds some (the control shows that the count can rise).
    it.each(['warn', 'enforce'])('OMC_HOOK_INTEGRITY=%s: a NODE_COMPILE_CACHE the user set is not used by the hook', (mode) => {
      const alone = join(root, 'user-cache-alone');
      const checked = join(root, 'user-cache-checked');
      const unchecked = join(root, 'user-cache-unchecked');
      expect(runRaw([], { NODE_COMPILE_CACHE: alone }).status).toBe(0);
      const hook = runHook('ok-hook.mjs', { OMC_HOOK_INTEGRITY: mode, NODE_COMPILE_CACHE: checked });
      expect(hook.status).toBe(0);
      expect(hook.seen).toEqual({ cache: checked, disable: '1' });
      expect(runHook('ok-hook.mjs', { NODE_COMPILE_CACHE: unchecked }).status).toBe(0);
      expect(countFiles(checked)).toBe(countFiles(alone));
      if (READS_COMPILE_CACHE) expect(countFiles(unchecked)).toBeGreaterThan(countFiles(alone));
      expect(existsSync(cacheDir)).toBe(false);
    });
  });
});
