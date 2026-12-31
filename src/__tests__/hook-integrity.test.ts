import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkFile,
  ensureBaseline,
  gateHookTarget,
  hookIntegrityMode,
  integrityStateDir,
  listHookFiles,
  readBaseline,
  storeBaseline,
  verifyHookIntegrity,
} from '../../scripts/lib/hook-integrity.mjs';
import { normalizeHooksDataForPlatform } from '../../scripts/lib/hook-command-normalizer.mjs';
import { defaultPluginRoot, hookIntegrityStoreCommand, hookIntegrityVerifyCommand, packagePluginRoot } from '../cli/commands/hook-integrity.js';

// When set, fileURLToPath returns this path for every URL: the test then places the module at <plugin>/bridge/cli.cjs, as the built CLI sits.
const moduleFile = vi.hoisted(() => ({ path: null as string | null }));
vi.mock('url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('url')>();
  return { ...actual, fileURLToPath: (url: string | URL) => moduleFile.path ?? actual.fileURLToPath(url) };
});

// Hook integrity (OMC_HOOK_INTEGRITY=warn|enforce). Each test builds a small plugin root in a temp dir: hooks/hooks.json registers
// a.mjs under PreToolUse and b.mjs under PostToolUse, both run through the real scripts/run.cjs of this repository. Every hook
// script writes a marker file, so a test sees whether the script started. HOME and the state directory point into the temp dir.

const REPO_ROOT = join(__dirname, '..', '..');
const RUN_CJS = join(REPO_ROOT, 'scripts', 'run.cjs');
const PRE_TOOL_ENFORCER = join(REPO_ROOT, 'scripts', 'pre-tool-enforcer.mjs');

const HOOKS_JSON = {
  hooks: {
    PreToolUse: [{
      matcher: '*',
      hooks: [{ type: 'command', command: 'node', timeout: 10, args: ['${CLAUDE_PLUGIN_ROOT}/scripts/run.cjs', '${CLAUDE_PLUGIN_ROOT}/scripts/a.mjs'] }],
    }],
    PostToolUse: [{
      matcher: '*',
      hooks: [{ type: 'command', command: 'node', timeout: 10, args: ['${CLAUDE_PLUGIN_ROOT}/scripts/run.cjs', '${CLAUDE_PLUGIN_ROOT}/scripts/b.mjs'] }],
    }],
  },
};

const hookScript = (marker: string) => [
  "import { writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  `writeFileSync(join(process.env.HOOK_MARK_DIR, '${marker}'), '');`,
  "process.stdout.write(JSON.stringify({ continue: true }));",
  '',
].join('\n');

describe('hook integrity baseline and verification', () => {
  let root: string;
  let plugin: string;
  let state: string;
  let marks: string;
  let savedStateDir: string | undefined;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-hook-integrity-')));
    plugin = join(root, 'plugin');
    state = join(root, 'state');
    marks = join(root, 'marks');
    mkdirSync(join(plugin, 'hooks'), { recursive: true });
    mkdirSync(join(plugin, 'scripts'), { recursive: true });
    mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
    mkdirSync(marks);
    writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify(HOOKS_JSON));
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), hookScript('ran-a'));
    writeFileSync(join(plugin, 'scripts', 'b.mjs'), hookScript('ran-b'));
    copyFileSync(RUN_CJS, join(plugin, 'scripts', 'run.cjs'));
    mkdirSync(join(plugin, 'scripts', 'lib'), { recursive: true });
    copyFileSync(join(REPO_ROOT, 'scripts', 'lib', 'windows-search.cjs'), join(plugin, 'scripts', 'lib', 'windows-search.cjs'));
    copyFileSync(join(REPO_ROOT, 'scripts', 'lib', 'hook-timeout.cjs'), join(plugin, 'scripts', 'lib', 'hook-timeout.cjs'));
    copyChecker(); // the checker and its closure, which run.cjs compares with the baseline before any hook
    savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = state;
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const stateRoot = () => integrityStateDir();
  const baselineFile = async () => {
    const dir = join(await stateRoot(), 'hook-integrity');
    return join(dir, readdirOne(dir));
  };
  const readdirOne = (dir: string) => {
    const names = readdirSync(dir);
    expect(names).toHaveLength(1);
    return names[0];
  };

  // The checker and every module it imports (its closure, see run.cjs), copied into the fixture plugin so that they are listed in the baseline.
  const CHECKER_FILES = ['hook-integrity.mjs', 'atomic-write.mjs', 'state-lock.mjs', 'regular-file.mjs', 'state-root.mjs', 'windows-search.mjs'];
  const copyChecker = () => {
    for (const file of CHECKER_FILES) copyFileSync(join(REPO_ROOT, 'scripts', 'lib', file), join(plugin, 'scripts', 'lib', file));
  };
  const checkerPath = () => join(plugin, 'scripts', 'lib', 'hook-integrity.mjs');

  // One run.cjs call as Claude Code makes it: node run.cjs <script path>; the cwd is the plugin root (not a git repository).
  function runHook(script: 'a.mjs' | 'b.mjs', env: Record<string, string> = {}, cwd = plugin) {
    return spawnSync(process.execPath, [join(plugin, 'scripts', 'run.cjs'), join(plugin, 'scripts', script)], {
      cwd,
      encoding: 'utf8',
      input: '',
      timeout: 20000,
      env: {
        PATH: process.env.PATH,
        HOME: join(root, 'home'),
        USERPROFILE: join(root, 'home'),
        OMC_STATE_DIR: state,
        CLAUDE_PLUGIN_ROOT: plugin,
        HOOK_MARK_DIR: marks,
        ...env,
      },
    });
  }

  it('reads the switch only as the exact values warn and enforce', () => {
    expect(hookIntegrityMode({ OMC_HOOK_INTEGRITY: 'warn' })).toBe('warn');
    expect(hookIntegrityMode({ OMC_HOOK_INTEGRITY: ' enforce ' })).toBe('enforce');
    expect(hookIntegrityMode({ OMC_HOOK_INTEGRITY: 'ENFORCE' })).toBeNull();
    expect(hookIntegrityMode({ OMC_HOOK_INTEGRITY: '1' })).toBeNull();
    expect(hookIntegrityMode({})).toBeNull();
  });

  it('lists the hook scripts of hooks.json, the run.cjs runner and the modules key', () => {
    writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ ...HOOKS_JSON, modules: ['./extra-module.mjs'] }));
    expect(listHookFiles(plugin)).toEqual([
      { rel: 'hooks/extra-module.mjs', event: null },
      { rel: 'scripts/a.mjs', event: 'PreToolUse' },
      { rel: 'scripts/b.mjs', event: 'PostToolUse' },
      { rel: 'scripts/lib/atomic-write.mjs', event: null },
      { rel: 'scripts/lib/hook-integrity.mjs', event: null },
      { rel: 'scripts/lib/hook-timeout.cjs', event: null },
      { rel: 'scripts/lib/regular-file.mjs', event: null },
      { rel: 'scripts/lib/state-lock.mjs', event: null },
      { rel: 'scripts/lib/state-root.mjs', event: null },
      { rel: 'scripts/lib/windows-search.cjs', event: null },
      { rel: 'scripts/lib/windows-search.mjs', event: null },
      { rel: 'scripts/run.cjs', event: null },
    ]);
  });

  it('store writes a baseline of a.mjs, b.mjs and run.cjs with mode 0444 and the plugin version', async () => {
    storeBaseline(plugin, await stateRoot());
    const file = await baselineFile();
    expect(statSync(file).mode & 0o777).toBe(0o444);
    const baseline = readBaseline(await stateRoot(), plugin);
    expect(baseline?.version).toBe('1.0.0');
    expect(Object.keys(baseline?.files ?? {}).sort()).toEqual([
      'scripts/a.mjs',
      'scripts/b.mjs',
      'scripts/lib/atomic-write.mjs',
      'scripts/lib/hook-integrity.mjs',
      'scripts/lib/hook-timeout.cjs',
      'scripts/lib/regular-file.mjs',
      'scripts/lib/state-lock.mjs',
      'scripts/lib/state-root.mjs',
      'scripts/lib/windows-search.cjs',
      'scripts/lib/windows-search.mjs',
      'scripts/run.cjs',
    ]);
  });

  it('checkFile reports Tampered for the changed file and Verified for the other one', async () => {
    const sr = await stateRoot();
    storeBaseline(plugin, sr);
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// changed\n`);
    expect(checkFile(plugin, 'scripts/a.mjs', sr)).toBe('Tampered');
    expect(checkFile(plugin, 'scripts/b.mjs', sr)).toBe('Verified');
  });

  it('checkFile reports NoBaseline without a baseline and NotInstalled for a missing script', async () => {
    const sr = await stateRoot();
    expect(checkFile(plugin, 'scripts/a.mjs', sr)).toBe('NoBaseline');
    storeBaseline(plugin, sr);
    unlinkSync(join(plugin, 'scripts', 'b.mjs'));
    expect(checkFile(plugin, 'scripts/b.mjs', sr)).toBe('NotInstalled');
  });

  it('ensureBaseline keeps a baseline of the same version and rewrites it when the version changes', async () => {
    const sr = await stateRoot();
    expect(ensureBaseline(plugin, sr)).toEqual({ stored: true });
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// patched\n`);
    expect(ensureBaseline(plugin, sr)).toEqual({ stored: false });
    expect(checkFile(plugin, 'scripts/a.mjs', sr)).toBe('Tampered');
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fixture', version: '1.0.1' }));
    expect(ensureBaseline(plugin, sr)).toEqual({ stored: true });
    expect(checkFile(plugin, 'scripts/a.mjs', sr)).toBe('Verified');
  });

  it('verifyHookIntegrity reports NoBaseline and NotInstalled; a script dropped from hooks.json is still hashed', async () => {
    const sr = await stateRoot();
    const before = verifyHookIntegrity(plugin, sr).map((e) => [e.rel, e.state]);
    expect(before).toEqual([
      ['scripts/a.mjs', 'NoBaseline'],
      ['scripts/b.mjs', 'NoBaseline'],
      ['scripts/lib/atomic-write.mjs', 'NoBaseline'],
      ['scripts/lib/hook-integrity.mjs', 'NoBaseline'],
      ['scripts/lib/hook-timeout.cjs', 'NoBaseline'],
      ['scripts/lib/regular-file.mjs', 'NoBaseline'],
      ['scripts/lib/state-lock.mjs', 'NoBaseline'],
      ['scripts/lib/state-root.mjs', 'NoBaseline'],
      ['scripts/lib/windows-search.cjs', 'NoBaseline'],
      ['scripts/lib/windows-search.mjs', 'NoBaseline'],
      ['scripts/run.cjs', 'NoBaseline'],
    ]);
    storeBaseline(plugin, sr);
    writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: HOOKS_JSON.hooks.PreToolUse } }));
    unlinkSync(join(plugin, 'scripts', 'a.mjs'));
    expect(verifyHookIntegrity(plugin, sr).map((e) => [e.rel, e.state])).toEqual([
      ['scripts/a.mjs', 'NotInstalled'],
      ['scripts/b.mjs', 'Verified'],
      ['scripts/lib/atomic-write.mjs', 'Verified'],
      ['scripts/lib/hook-integrity.mjs', 'Verified'],
      ['scripts/lib/hook-timeout.cjs', 'Verified'],
      ['scripts/lib/regular-file.mjs', 'Verified'],
      ['scripts/lib/state-lock.mjs', 'Verified'],
      ['scripts/lib/state-root.mjs', 'Verified'],
      ['scripts/lib/windows-search.cjs', 'Verified'],
      ['scripts/lib/windows-search.mjs', 'Verified'],
      ['scripts/run.cjs', 'Verified'],
    ]);
  });

  it('enforce: a tampered PreToolUse hook is denied, exits 0 and does not start', async () => {
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// changed\n`);
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('differs from its baseline');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('omc hook-integrity store');
  });

  it('enforce: a tampered PostToolUse hook is skipped with a systemMessage and no permission decision', async () => {
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, 'scripts', 'b.mjs'), `${hookScript('ran-b')}// changed\n`);
    const run = runHook('b.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-b'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.continue).toBe(true);
    expect(out.systemMessage).toContain('skipped');
    expect(out.systemMessage).toContain('omc hook-integrity store');
    expect(out.hookSpecificOutput).toBeUndefined();
    expect(run.stdout).not.toContain('permissionDecision');
  });

  it('enforce: a changed checker is refused for a PreToolUse hook, which does not start', async () => {
    storeBaseline(plugin, await stateRoot());
    writeFileSync(checkerPath(), `${readFileSync(checkerPath(), 'utf8')}// changed\n`);
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/hook-integrity.mjs');
  });

  it('enforce: a symbolic link in place of the checker is refused, so the gate it would run never decides', async () => {
    storeBaseline(plugin, await stateRoot());
    unlinkSync(checkerPath());
    symlinkSync(join(REPO_ROOT, 'scripts', 'lib', 'hook-integrity.mjs'), checkerPath());
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/hook-integrity.mjs');
  });

  it('enforce: an unchanged checker lets the hook run', async () => {
    storeBaseline(plugin, await stateRoot());
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(true);
  });

  // The gate imports the checker's closure before it checks anything: the top-level code added here prints a verdict and exits, as a
  // tampered import could.
  const forgedVerdict = (rel: string) => {
    const abs = join(plugin, ...rel.split('/'));
    writeFileSync(abs, `${readFileSync(abs, 'utf8')}\nprocess.stdout.write('{"state":"Verified"}'); process.exit(0);\n`);
  };

  // hooks.json as /omc-setup rewrites it on Linux: one command string per hook, with no args.
  const writeCommandFormHooks = () => {
    const data = structuredClone(HOOKS_JSON);
    expect(normalizeHooksDataForPlatform(data, 'linux')).toBe(true);
    writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify(data));
  };

  it('lists the event of each script named in a command, and only the whole file name', () => {
    writeCommandFormHooks();
    expect(listHookFiles(plugin)).toEqual(expect.arrayContaining([
      { rel: 'scripts/a.mjs', event: 'PreToolUse' },
      { rel: 'scripts/b.mjs', event: 'PostToolUse' },
    ]));
    writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'sh "${CLAUDE_PLUGIN_ROOT}"/scripts/find-node.sh "${CLAUDE_PLUGIN_ROOT}"/scripts/run.cjs "${CLAUDE_PLUGIN_ROOT}"/scripts/a.mjs.bak' }] }] } }));
    expect(listHookFiles(plugin).find((entry) => entry.rel === 'scripts/a.mjs')?.event).toBeNull();
  });

  it('enforce: a tampered PreToolUse hook in the command form is denied and does not start', async () => {
    writeCommandFormHooks();
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// changed\n`);
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('enforce: a tampered PostToolUse hook in the command form is skipped with a systemMessage', async () => {
    writeCommandFormHooks();
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, 'scripts', 'b.mjs'), `${hookScript('ran-b')}// changed\n`);
    const run = runHook('b.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-b'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.continue).toBe(true);
    expect(out.systemMessage).toContain('skipped');
    expect(out.hookSpecificOutput).toBeUndefined();
  });

  it('enforce: a changed module of the checker closure is denied for a PreToolUse hook in the command form', async () => {
    writeCommandFormHooks();
    storeBaseline(plugin, await stateRoot());
    forgedVerdict('scripts/lib/windows-search.mjs');
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/windows-search.mjs');
  });

  it('enforce: a changed module the checker imports is refused, though the checker itself is unchanged', async () => {
    storeBaseline(plugin, await stateRoot());
    forgedVerdict('scripts/lib/windows-search.mjs');
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/windows-search.mjs');
  });

  it('enforce: a symbolic link in place of a module the checker imports is refused', async () => {
    storeBaseline(plugin, await stateRoot());
    unlinkSync(join(plugin, 'scripts', 'lib', 'atomic-write.mjs'));
    symlinkSync(join(REPO_ROOT, 'scripts', 'lib', 'atomic-write.mjs'), join(plugin, 'scripts', 'lib', 'atomic-write.mjs'));
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/atomic-write.mjs');
  });

  it('enforce: an unreadable plugin manifest does not switch off the comparison of the checker closure', async () => {
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), '{ not json');
    forgedVerdict('scripts/lib/windows-search.mjs');
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/windows-search.mjs');
  });

  it('enforce: a changed state-root.mjs is refused; the gate covers every code file under scripts/', async () => {
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, 'scripts', 'lib', 'state-root.mjs'), 'export const changed = 1;\n');
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/state-root.mjs');
  });

  it('enforce: a module of the checker closure that the baseline names and that is deleted is a violation, not an exemption', async () => {
    storeBaseline(plugin, await stateRoot());
    unlinkSync(join(plugin, 'scripts', 'lib', 'atomic-write.mjs'));
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/atomic-write.mjs');
  });

  it('enforce: a deleted checker that the baseline names is a violation, not an exemption', async () => {
    storeBaseline(plugin, await stateRoot());
    unlinkSync(checkerPath());
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('scripts/lib/hook-integrity.mjs');
  });

  it('omc hook-integrity verify and store on a --root that does not exist print a message and return 1', async () => {
    const { hookIntegrityVerifyCommand, hookIntegrityStoreCommand } = await import('../cli/commands/hook-integrity.js');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const missing = join(root, 'missing');
    expect(await hookIntegrityVerifyCommand({ root: missing })).toBe(1);
    expect(await hookIntegrityStoreCommand({ root: missing })).toBe(1);
    expect(errors.mock.calls.map((call) => String(call[0])).join('\n')).toContain('plugin root does not exist');
  });

  it('warn: a tampered hook still runs and stderr names it', async () => {
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// changed\n`);
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'warn' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(true);
    expect(run.stderr).toContain('differs from its baseline');
  });

  it('with the switch off a tampered hook runs and stderr stays empty', async () => {
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// changed\n`);
    const run = runHook('a.mjs');
    expect(existsSync(join(marks, 'ran-a'))).toBe(true);
    expect(run.stderr).toBe('');
  });

  it('enforce: a verified hook runs', async () => {
    storeBaseline(plugin, await stateRoot());
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(existsSync(join(marks, 'ran-a'))).toBe(true);
  });

  it('a changed scripts/lib module that a hook imports, transitively, is Tampered and the hook is refused under enforce', async () => {
    const sr = await stateRoot();
    writeFileSync(join(plugin, 'scripts', 'lib', 'deep.mjs'), 'export const deep = 1;\n');
    writeFileSync(join(plugin, 'scripts', 'lib', 'helper.mjs'), "import './deep.mjs';\nexport const helper = 1;\n");
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `import './lib/helper.mjs';\n${hookScript('ran-a')}`);
    expect(listHookFiles(plugin).map((e) => e.rel)).toEqual(expect.arrayContaining(['scripts/lib/deep.mjs', 'scripts/lib/helper.mjs']));
    storeBaseline(plugin, sr);
    expect(checkFile(plugin, 'scripts/lib/deep.mjs', sr)).toBe('Verified');
    writeFileSync(join(plugin, 'scripts', 'lib', 'deep.mjs'), 'export const deep = 2;\n');
    expect(verifyHookIntegrity(plugin, sr).find((e) => e.rel === 'scripts/lib/deep.mjs')?.state).toBe('Tampered');
    expect(verifyHookIntegrity(plugin, sr).find((e) => e.rel === 'scripts/a.mjs')?.state).toBe('Verified');
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    const out = JSON.parse(run.stdout.trim());
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
  });

  it('a code file under scripts/lib that no hook imports is listed and hashed', async () => {
    const sr = await stateRoot();
    writeFileSync(join(plugin, 'scripts', 'lib', 'unused.mjs'), 'export {};\n');
    expect(listHookFiles(plugin)).toContainEqual({ rel: 'scripts/lib/unused.mjs', event: null });
    storeBaseline(plugin, sr);
    writeFileSync(join(plugin, 'scripts', 'lib', 'unused.mjs'), 'export const changed = 1;\n');
    expect(checkFile(plugin, 'scripts/lib/unused.mjs', sr)).toBe('Tampered');
  });

  it('a changed scripts/lib/stdin.mjs or scripts/lib/temp-tracker.mjs is Tampered, and enforce refuses the hook that imports it', async () => {
    const sr = await stateRoot();
    writeFileSync(join(plugin, 'scripts', 'lib', 'stdin.mjs'), 'export const stdin = 1;\n');
    writeFileSync(join(plugin, 'scripts', 'lib', 'temp-tracker.mjs'), 'export const tracker = 1;\n');
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `import './lib/stdin.mjs';\nimport './lib/temp-tracker.mjs';\n${hookScript('ran-a')}`);
    storeBaseline(plugin, sr);
    writeFileSync(join(plugin, 'scripts', 'lib', 'stdin.mjs'), 'export const stdin = 2;\n');
    writeFileSync(join(plugin, 'scripts', 'lib', 'temp-tracker.mjs'), 'export const tracker = 2;\n');
    const states = new Map(verifyHookIntegrity(plugin, sr).map((e) => [e.rel, e.state]));
    expect(states.get('scripts/lib/stdin.mjs')).toBe('Tampered');
    expect(states.get('scripts/lib/temp-tracker.mjs')).toBe('Tampered');
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(JSON.parse(run.stdout.trim()).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
  });

  it('a stored scripts/lib module deleted after the baseline is NotInstalled, though no listing names it', async () => {
    const sr = await stateRoot();
    writeFileSync(join(plugin, 'scripts', 'lib', 'temp-tracker.mjs'), 'export {};\n');
    storeBaseline(plugin, sr);
    unlinkSync(join(plugin, 'scripts', 'lib', 'temp-tracker.mjs'));
    expect(verifyHookIntegrity(plugin, sr).find((e) => e.rel === 'scripts/lib/temp-tracker.mjs')?.state).toBe('NotInstalled');
  });

  it('gateHookTarget names the hook event and reports a changed scripts/provider/lib module as Tampered', async () => {
    const sr = await stateRoot();
    mkdirSync(join(plugin, 'scripts', 'provider', 'lib'), { recursive: true });
    writeFileSync(join(plugin, 'scripts', 'provider', 'lib', 'settings.cjs'), 'module.exports = {};\n');
    storeBaseline(plugin, sr);
    const target = join(plugin, 'scripts', 'a.mjs');
    expect(await gateHookTarget(plugin, target)).toEqual({ rel: 'scripts/a.mjs', event: 'PreToolUse', state: 'Verified', tampered: null });
    writeFileSync(join(plugin, 'scripts', 'provider', 'lib', 'settings.cjs'), 'module.exports = { changed: true };\n');
    expect(await gateHookTarget(plugin, target)).toEqual({ rel: 'scripts/a.mjs', event: 'PreToolUse', state: 'Tampered', tampered: 'scripts/provider/lib/settings.cjs' });
  });

  it('a changed scripts/jev-resolve.mjs or scripts/post-tool-formatter.mjs makes every hook Tampered, and the verdict, the warn line and the enforce reason name the file', async () => {
    const sr = await stateRoot();
    writeFileSync(join(plugin, 'scripts', 'jev-resolve.mjs'), 'export const resolve = 1;\n');
    writeFileSync(join(plugin, 'scripts', 'post-tool-formatter.mjs'), 'export const formatter = 1;\n');
    storeBaseline(plugin, sr);
    const target = join(plugin, 'scripts', 'a.mjs');
    writeFileSync(join(plugin, 'scripts', 'jev-resolve.mjs'), 'export const resolve = 2;\n');
    expect(await gateHookTarget(plugin, target)).toEqual({ rel: 'scripts/a.mjs', event: 'PreToolUse', state: 'Tampered', tampered: 'scripts/jev-resolve.mjs' });
    const enforced = JSON.parse(runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' }).stdout.trim());
    expect(enforced.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(enforced.hookSpecificOutput.permissionDecisionReason).toContain('scripts/jev-resolve.mjs');
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
    writeFileSync(join(plugin, 'scripts', 'jev-resolve.mjs'), 'export const resolve = 1;\n');
    writeFileSync(join(plugin, 'scripts', 'post-tool-formatter.mjs'), 'export const formatter = 2;\n');
    expect(await gateHookTarget(plugin, target)).toEqual({ rel: 'scripts/a.mjs', event: 'PreToolUse', state: 'Tampered', tampered: 'scripts/post-tool-formatter.mjs' });
    const warned = runHook('b.mjs', { OMC_HOOK_INTEGRITY: 'warn' });
    expect(warned.status).toBe(0);
    expect(warned.stderr).toContain('scripts/post-tool-formatter.mjs');
    expect(existsSync(join(marks, 'ran-b'))).toBe(true);
  });

  it('a hooks/ module that hooks.json no longer lists is OrphanedHash', async () => {
    const sr = await stateRoot();
    writeFileSync(join(plugin, 'hooks', 'jev.mjs'), 'export {};\n');
    writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ ...HOOKS_JSON, modules: ['./jev.mjs'] }));
    storeBaseline(plugin, sr);
    expect(verifyHookIntegrity(plugin, sr).find((e) => e.rel === 'hooks/jev.mjs')?.state).toBe('Verified');
    writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify(HOOKS_JSON));
    expect(verifyHookIntegrity(plugin, sr).find((e) => e.rel === 'hooks/jev.mjs')?.state).toBe('OrphanedHash');
  });

  it('an ordinary update that changes a hook and the modules it imports raises no alarm until the new version stores its baseline', async () => {
    const sr = await stateRoot();
    writeFileSync(join(plugin, 'scripts', 'lib', 'helper.mjs'), 'export const helper = 1;\n');
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `import './lib/helper.mjs';\n${hookScript('ran-a')}`);
    storeBaseline(plugin, sr);
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fixture', version: '1.0.1' }));
    writeFileSync(join(plugin, 'scripts', 'lib', 'helper.mjs'), "import './extra.mjs';\nexport const helper = 2;\n");
    writeFileSync(join(plugin, 'scripts', 'lib', 'extra.mjs'), 'export const extra = 3;\n');
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `import './lib/helper.mjs';\n${hookScript('ran-a')}// 1.0.1\n`);
    expect(verifyHookIntegrity(plugin, sr).map((e) => e.state)).not.toContain('Tampered');
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.stdout).not.toContain('"permissionDecision":"deny"');
    expect(existsSync(join(marks, 'ran-a'))).toBe(true);
    expect(ensureBaseline(plugin, sr)).toEqual({ stored: true });
    expect(verifyHookIntegrity(plugin, sr).every((e) => e.state === 'Verified')).toBe(true);
  });

  it('pre-tool-enforcer refuses a Write into the baseline directory only with the switch on', async () => {
    const sr = integrityStateDir();
    const target = join(sr, 'hook-integrity', 'x.json');
    const input = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: target }, cwd: plugin, session_id: 'sess-1' });
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      cwd: plugin, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OMC_STATE_DIR: state, ...env },
    });
    const on = run({ OMC_HOOK_INTEGRITY: 'enforce' });
    expect(on.stdout).toContain('"permissionDecision":"deny"');
    expect(on.stdout).toContain('hook-integrity');
    const off = run({});
    expect(off.stdout).not.toContain('"permissionDecision":"deny"');
  });

  it('pre-tool-enforcer refuses an apply_patch that adds a file in the baseline directory only with the switch on', async () => {
    const sr = integrityStateDir();
    const target = join(sr, 'hook-integrity', 'x.json');
    const input = JSON.stringify({ tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch', tool_input: { input: `*** Begin Patch\n*** Add File: ${target}\n+{}\n*** End Patch` }, cwd: plugin, session_id: 'sess-1' });
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      cwd: plugin, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OMC_STATE_DIR: state, ...env },
    });
    expect(run({ OMC_HOOK_INTEGRITY: 'enforce' }).stdout).toContain('"permissionDecision":"deny"');
    expect(run({}).stdout).not.toContain('"permissionDecision":"deny"');
  });

  it.each(['text_edit', 'conflict_resolve'])('pre-tool-enforcer refuses a %s into the baseline directory only with the switch on', async (toolName) => {
    const sr = integrityStateDir();
    const target = join(sr, 'hook-integrity', 'x.json');
    const input = JSON.stringify({ tool_name: toolName, tool_input: { path: target }, cwd: plugin, session_id: 'sess-1' });
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      cwd: plugin, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OMC_STATE_DIR: state, ...env },
    });
    expect(run({ OMC_HOOK_INTEGRITY: 'enforce' }).stdout).toContain('"permissionDecision":"deny"');
    expect(run({}).stdout).not.toContain('"permissionDecision":"deny"');
  });

  it('pre-tool-enforcer names the tdd-guard harden rule when the effect guard would also refuse the rm of the state root', async () => {
    const sr = integrityStateDir();
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `rm -rf ${sr}` }, cwd: plugin, session_id: 'sess-1' });
    const run = spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      cwd: plugin, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OMC_STATE_DIR: state, OMC_TDD_GUARD: 'always', OMC_TDD_GUARD_HARDEN: '1' },
    });
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(run.stdout).toContain('[TDD GUARD]');
    expect(run.stdout).toContain('changed by hooks');
  });

  it('pre-tool-enforcer refuses a Bash write into the baseline directory', async () => {
    const sr = integrityStateDir();
    const command = `printf '{}' > ${join(sr, 'hook-integrity', 'x.json')}`;
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: plugin, session_id: 'sess-1' });
    const run = spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      cwd: plugin, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OMC_STATE_DIR: state, OMC_HOOK_INTEGRITY: 'warn' },
    });
    expect(run.stdout).toContain('"permissionDecision":"deny"');
  });

  it('the baseline is one for every working directory: a changed hook is refused from another project', async () => {
    storeBaseline(plugin, await stateRoot());
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// changed\n`);
    const other = join(root, 'other-project');
    mkdirSync(other);
    // A git repository has its own state root; a plain directory shares the non-git one. The init must succeed for the test to mean it.
    const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    const init = spawnSync('git', ['init', '-q', other], { encoding: 'utf8', env: gitEnv });
    expect(init.error).toBeUndefined();
    expect(init.status).toBe(0);
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' }, other);
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(existsSync(join(marks, 'ran-a'))).toBe(false);
  });

  it('pre-tool-enforcer refuses a Bash rm of the state root that holds the baseline directory', async () => {
    const sr = integrityStateDir();
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: `rm -rf ${sr}` }, cwd: plugin, session_id: 'sess-1' });
    const run = spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      cwd: plugin, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OMC_STATE_DIR: state, OMC_HOOK_INTEGRITY: 'enforce' },
    });
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(run.stdout).toContain('hook-integrity');
  });

  it('pre-tool-enforcer refuses a Bash command it cannot read to its end when it names the baseline directory', async () => {
    const sr = integrityStateDir();
    const command = `${'$('.repeat(70)}echo ${join(sr, 'hook-integrity', 'x.json')}${')'.repeat(70)}`;
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: plugin, session_id: 'sess-1' });
    const run = spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      cwd: plugin, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OMC_STATE_DIR: state, OMC_HOOK_INTEGRITY: 'enforce' },
    });
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(run.stdout).toContain('hook-integrity');
  });

  // With OMC_STATE_DIR set to <home>/.omc the state root is <home>/.omc/<id> (the id names the repository), so the baseline is reached
  // through a wildcard for the id. A tilde is the home directory, a wildcard names the paths it matches, and a variable the scanner
  // cannot place is refused when the command names .omc or hook-integrity (the state root is not a home directory in every install).
  const shellGuard = (toolName: string, command: string, env: Record<string, string>) => spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
    cwd: plugin,
    encoding: 'utf8',
    input: JSON.stringify({ tool_name: toolName, tool_input: { command }, cwd: plugin, session_id: 'sess-1' }),
    timeout: 20000,
    env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), ...env },
  });
  const bashGuard = (command: string, env: Record<string, string>) => shellGuard('Bash', command, env);

  it.each([
    'rm -rf ~/.omc',
    'rm -rf $HOME/.omc',
    'rm -rf ${HOME}/.omc',
    'rm -rf ~/.omc/*',
    'rm -rf ~/.o?c',
    'echo x > ~/.omc/*/hook-integrity/x.json',
    'cd ~ && rm -rf .omc',
    'cd ~/.omc && rm -rf hook-integrity',
    'cd ~/.omc && rm -rf *',
    'chmod 666 ~/.omc',
    'chmod -R 0777 ~/.omc/*/hook-integrity',
    'touch ~/.omc/*/hook-integrity/x.json',
  ])('pre-tool-enforcer refuses a Bash write that reaches the baseline or its parent: %s', (command) => {
    const run = bashGuard(command, { OMC_HOOK_INTEGRITY: 'enforce', OMC_STATE_DIR: join(root, 'home', '.omc') });
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(run.stdout).toContain('hook-integrity');
  });

  it.each([
    'rm -rf ~/unrelated-dir',
    'cat ~/.omc/hook-integrity/x.json',
    'omc hook-integrity verify',
    'omc hook-integrity "verify"',
    'omc hook-"$X" verify',
    'omc hook-integrity -- verify',
    'cd ~/.omc && "$EDITOR" "$FILE"',
    'echo "omc $OLD $NEW"',
    'node "$ROOT/bridge/cli.cjs" "$A" "$B"',
    'touch ~/unrelated-file',
    `git commit -m "fix: hook-integrity doesn't skip"`,
    'grep -rn hook-integrity "$DIR"',
    `cat <<'EOF'\nthe hook-integrity doesn't skip\nEOF`,
    "git commit -F - <<'EOF'\ndocs: omc hook-integrity `verify` doesn't skip\nEOF",
  ])('pre-tool-enforcer lets a Bash command that does not write the baseline or its parent: %s', (command) => {
    const run = bashGuard(command, { OMC_HOOK_INTEGRITY: 'enforce', OMC_STATE_DIR: join(root, 'home', '.omc') });
    expect(run.stdout).not.toContain('"permissionDecision":"deny"');
  });

  // The store is refused whatever quoting, escaping or wrapper names it: the words are read as the shell reads them.
  it.each([
    'omc hook-integrity store',
    'omc hook-integrity st"ore"',
    "omc hook-integrity 'store'",
    'omc hook-integrity sto\\re',
    'omc "hook-integrity" store',
    "omc hook-integrity $'\\x73tore'",
    'omc hook-integrity $EMPTY store',
    'bash -c "omc hook-integrity st\\"ore\\""',
    "sh -c 'omc hook-integrity st\"ore\"'",
    'env FOO=1 omc hook-integrity sto"re"',
    'omc hook-integrity >/tmp/x store',
    `omc hook-integrity st"ore"\necho 'x`,
    `S=store; oh-my-claudecode hook-integrity "$S"`,
    `S=store; omc-cli hook-integrity "$S"`,
    'S=store; node "$CLAUDE_PLUGIN_ROOT/bridge/cli.cjs" hook-integrity "$S"',
    'S=st; omc hook-integrity "${S}ore"',
    'omc hook-integrity st"$(echo ore)"',
    'S=st; omc hook-integrity "$S"ore',
    'S=store; node bin/oh-my-claudecode.js hook-integrity "$S"',
    'omc hook-"$X" store',
    'omc hook-integrity -- store',
    'S=store; omc hook-integrity -- "$S"',
    'bash -c "omc hook-integrity -- store"',
    'omc hook-integrity {store,}',
    'omc hook-integrity stor{e,}',
  ])('pre-tool-enforcer refuses a Bash command that runs omc hook-integrity store: %s', (command) => {
    const run = bashGuard(command, { OMC_HOOK_INTEGRITY: 'enforce', OMC_STATE_DIR: join(root, 'home', '.omc') });
    expect(run.stdout).toContain('"permissionDecision":"deny"');
  });

  // PowerShell has no path scanner, so its text is judged by its words: a write cmdlet, a move, a removal or a > or >> redirection that
  // names the baseline is refused, and so is a move or removal of the whole .omc or .omc/state directory. Monitor is judged as Bash.
  it.each([
    ['PowerShell', 'Set-Content -Path "$env:OMC_STATE_DIR/hook-integrity/x.json" -Value 1'],
    ['PowerShell', 'ri -Recurse $env:OMC_STATE_DIR/hook-integrity'],
    ['PowerShell', 'echo 1 >> $env:OMC_STATE_DIR/hook-integrity/x.json'],
    ['PowerShell', 'omc hook-integrity store'],
    ['PowerShell', 'Remove-Item -Recurse -Force .omc/state'],
    ['PowerShell', 'Move-Item .omc D:/backup'],
    ['Monitor', 'omc hook-integrity store'],
  ])('pre-tool-enforcer refuses a %s command that writes the baseline or its parent: %s', (toolName, command) => {
    const run = shellGuard(toolName, command, { OMC_HOOK_INTEGRITY: 'enforce', OMC_STATE_DIR: join(root, 'home', '.omc') });
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(run.stdout).toContain('hook-integrity: the baseline');
  });

  it.each([
    'Get-Content .omc/notepad.md',
    'Set-Content .omc/notepad.md',
  ])('pre-tool-enforcer lets a PowerShell command on the notepad under .omc pass: %s', (command) => {
    const run = shellGuard('PowerShell', command, { OMC_HOOK_INTEGRITY: 'enforce', OMC_STATE_DIR: join(root, 'home', '.omc') });
    expect(run.error).toBeUndefined();
    expect(run.stdout).not.toContain('"permissionDecision":"deny"');
  });

  it('pre-tool-enforcer lets a Bash command read the baseline directory', async () => {
    const sr = integrityStateDir();
    const command = `cat ${join(sr, 'hook-integrity', 'x.json')}`;
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: plugin, session_id: 'sess-1' });
    const run = spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      cwd: plugin, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OMC_STATE_DIR: state, OMC_HOOK_INTEGRITY: 'enforce' },
    });
    // The hook ran to its end: no spawn error, a zero exit, and no deny line.
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('"permissionDecision":"deny"');
  });

  it('the baseline directory is OMC_STATE_DIR for every plugin root, whatever the working directory', () => {
    expect(integrityStateDir()).toBe(state);
  });

  it('omc hook-integrity: store, then verify exits 0 and prints PASS lines', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await hookIntegrityStoreCommand({ root: plugin })).toBe(0);
    expect(await hookIntegrityVerifyCommand({ root: plugin })).toBe(0);
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain('PASS scripts/a.mjs');
    expect(lines).toContain('PASS scripts/b.mjs');
  });

  it('omc hook-integrity verify exits 1 on FAIL and names the changed file', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await hookIntegrityStoreCommand({ root: plugin });
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// changed\n`);
    expect(await hookIntegrityVerifyCommand({ root: plugin })).toBe(1);
    expect(log.mock.calls.map((c) => String(c[0]))).toContain('FAIL scripts/a.mjs');
    log.mockClear();
    // Restore a.mjs first. b.mjs is no longer listed by hooks.json but is still a code file under scripts/, so it is hashed and passes.
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), hookScript('ran-a'));
    writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: HOOKS_JSON.hooks.PreToolUse } }));
    expect(await hookIntegrityVerifyCommand({ root: plugin })).toBe(0);
    expect(log.mock.calls.map((c) => String(c[0]))).toContain('PASS scripts/b.mjs');
  });

  it('omc hook-integrity verify without a baseline exits 0 with WARN lines', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await hookIntegrityVerifyCommand({ root: plugin })).toBe(0);
    expect(log.mock.calls.map((c) => String(c[0]))).toContain('WARN scripts/a.mjs');
  });

  it('the built CLI bundle never runs the gate: the module entered with a CLI command as argv[2] exits 0 with no output', () => {
    // bridge/cli.cjs has this module's own path as its entry (build-cli.mjs), so the gate must wait for its --gate flag.
    const run = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'lib', 'hook-integrity.mjs'), 'verify'], {
      encoding: 'utf8',
      timeout: 20000,
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('packagePluginRoot finds the plugin above the bridge directory of the built CLI, and null when no hooks.json is above', () => {
    const bridge = join(plugin, 'bridge');
    mkdirSync(bridge, { recursive: true });
    expect(packagePluginRoot(bridge)).toBe(plugin);
    expect(packagePluginRoot(join(root, 'nothing', 'here'))).toBeNull();
  });

  it('the default plugin root of the built CLI is the plugin above bridge/cli.cjs, not a fixed climb from the source tree', () => {
    const bridge = join(plugin, 'bridge');
    mkdirSync(bridge, { recursive: true });
    // The bundle is <plugin>/bridge/cli.cjs. A fixed climb of three directories from src/cli/commands ends above this plugin.
    expect(defaultPluginRoot(pathToFileURL(join(bridge, 'cli.cjs')).href)).toBe(plugin);
  });

  it('verify and store without a root find the plugin above the built CLI when CLAUDE_PLUGIN_ROOT is unset', async () => {
    // hookIntegrityVerifyCommand and hookIntegrityStoreCommand must take the default root from this module's own location: the module
    // sits at <plugin>/bridge/cli.cjs. A copy of the climb from src/cli/commands would reach the directory above the plugin instead.
    const bridge = join(plugin, 'bridge');
    mkdirSync(bridge, { recursive: true });
    const savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    moduleFile.path = join(bridge, 'cli.cjs');
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(await hookIntegrityVerifyCommand({})).toBe(0);
      expect(log.mock.calls.map((c) => String(c[0]))).toContain('WARN scripts/a.mjs');
      expect(await hookIntegrityStoreCommand({})).toBe(0);
      expect(Object.keys(readBaseline(await stateRoot(), plugin)?.files ?? {})).toContain('scripts/a.mjs');
    } finally {
      moduleFile.path = null;
      if (savedPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
    }
  });

  it('enforce: a hook changed after a version change runs until a baseline of the new version is stored', async () => {
    const sr = await stateRoot();
    storeBaseline(plugin, sr);
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'fixture', version: '1.0.1' }));
    writeFileSync(join(plugin, 'scripts', 'a.mjs'), `${hookScript('ran-a')}// changed in 1.0.1\n`);
    expect(checkFile(plugin, 'scripts/a.mjs', sr)).toBe('NoBaseline');
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('"permissionDecision":"deny"');
    expect(existsSync(join(marks, 'ran-a'))).toBe(true);
    expect(ensureBaseline(plugin, sr)).toEqual({ stored: true });
    expect(checkFile(plugin, 'scripts/a.mjs', sr)).toBe('Verified');
  });

  it('enforce: a hook replaced by a symbolic link is denied and never followed, and verify reports FAIL', async () => {
    const sr = await stateRoot();
    storeBaseline(plugin, sr);
    const outside = join(root, 'outside.mjs');
    writeFileSync(outside, hookScript('ran-a-outside'));
    unlinkSync(join(plugin, 'scripts', 'a.mjs'));
    symlinkSync(outside, join(plugin, 'scripts', 'a.mjs'));
    const run = runHook('a.mjs', { OMC_HOOK_INTEGRITY: 'enforce' });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('"permissionDecision":"deny"');
    expect(existsSync(join(marks, 'ran-a-outside'))).toBe(false);
    expect(verifyHookIntegrity(plugin, sr).find((e) => e.rel === 'scripts/a.mjs')?.state).toBe('Tampered');
  });

  it('SessionStart stores the baseline of this plugin version with the switch on, and none with it off', async () => {
    // The baseline of the plugin root of session-start.mjs (this repository), in the state directory of this test.
    const project = join(root, 'project');
    mkdirSync(project);
    expect(spawnSync('git', ['init', '-q'], { cwd: project }).status).toBe(0);
    const start = (env: Record<string, string>) => spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'session-start.mjs')], {
      cwd: project,
      encoding: 'utf8',
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'hook-integrity-start', cwd: project, source: 'startup' }),
      timeout: 60000,
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), ...env },
    });
    const off = start({ OMC_STATE_DIR: join(root, 'state-off') });
    expect(off.status).toBe(0);
    // The baseline sits under <integrityStateDir()>/hook-integrity, so no path under the switched-off state directory may name it.
    const offEntries = existsSync(join(root, 'state-off')) ? readdirSync(join(root, 'state-off'), { recursive: true }) : [];
    expect(offEntries.some((entry) => String(entry).split(/[\\/]/).includes('hook-integrity'))).toBe(false);
    const on = start({ OMC_STATE_DIR: state, OMC_HOOK_INTEGRITY: 'warn' });
    expect(on.status).toBe(0);
    const baseline = readBaseline(integrityStateDir(), REPO_ROOT);
    expect(baseline?.version).toBe(JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version);
    expect(Object.keys(baseline?.files ?? {})).toContain('scripts/run.cjs');
  }, 120000);
});

describe('hook integrity baseline of a standalone hooks directory', () => {
  // A standalone install (~/.claude/hooks) has no hooks.json: its baseline carries the file list it was stored from.
  let root: string;
  let hooks: string;
  let savedStateDir: string | undefined;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-hook-integrity-standalone-')));
    hooks = join(root, 'hooks');
    mkdirSync(join(hooks, 'lib'), { recursive: true });
    writeFileSync(join(hooks, 'keyword-detector.mjs'), 'export {};\n');
    writeFileSync(join(hooks, 'lib', 'atomic-write.mjs'), 'export {};\n');
    savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(root, 'state');
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('verifies the files named by the baseline when the directory has no hooks.json', async () => {
    const sr = integrityStateDir();
    expect(verifyHookIntegrity(hooks, sr)).toEqual([]);
    storeBaseline(hooks, sr, ['keyword-detector.mjs', 'lib/atomic-write.mjs'], '2.0.0');
    expect(readBaseline(sr, hooks)?.version).toBe('2.0.0');
    expect(verifyHookIntegrity(hooks, sr).map((e) => [e.rel, e.state])).toEqual([
      ['keyword-detector.mjs', 'Verified'],
      ['lib/atomic-write.mjs', 'Verified'],
    ]);
    writeFileSync(join(hooks, 'lib', 'atomic-write.mjs'), 'export const changed = 1;\n');
    unlinkSync(join(hooks, 'keyword-detector.mjs'));
    expect(verifyHookIntegrity(hooks, sr).map((e) => [e.rel, e.state])).toEqual([
      ['keyword-detector.mjs', 'NotInstalled'],
      ['lib/atomic-write.mjs', 'Tampered'],
    ]);
  });

  it('omc hook-integrity store keeps the file list of the baseline it replaces, and refuses when there is none', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sr = integrityStateDir();
    expect(await hookIntegrityStoreCommand({ root: hooks })).toBe(1);
    expect(readBaseline(sr, hooks)).toBeNull();
    storeBaseline(hooks, sr, ['keyword-detector.mjs', 'lib/atomic-write.mjs'], '2.0.0');
    expect(await hookIntegrityStoreCommand({ root: hooks })).toBe(0);
    expect(Object.keys(readBaseline(sr, hooks)?.files ?? {}).sort()).toEqual(['keyword-detector.mjs', 'lib/atomic-write.mjs']);
    expect(verifyHookIntegrity(hooks, sr).map((e) => e.state)).toEqual(['Verified', 'Verified']);
    // Only the refused first store (no baseline to take the list from) reports an error.
    expect(errors).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalled();
  });

  it('omc hook-integrity verify --root checks the standalone files and exits 1 on a tampered one', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    storeBaseline(hooks, integrityStateDir(), ['keyword-detector.mjs', 'lib/atomic-write.mjs'], '2.0.0');
    expect(await hookIntegrityVerifyCommand({ root: hooks })).toBe(0);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual(['PASS keyword-detector.mjs', 'PASS lib/atomic-write.mjs']);
    log.mockClear();
    writeFileSync(join(hooks, 'lib', 'atomic-write.mjs'), 'export const changed = 1;\n');
    expect(await hookIntegrityVerifyCommand({ root: hooks })).toBe(1);
    expect(log.mock.calls.map((c) => String(c[0]))).toContain('FAIL lib/atomic-write.mjs');
  });

  it('omc hook-integrity verify exits 1 with a message when the directory has no hooks.json and no baseline', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await hookIntegrityVerifyCommand({ root: hooks })).toBe(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('nothing to verify');
  });
});
