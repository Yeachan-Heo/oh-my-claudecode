import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ALIAS_REGISTRY, readTelemetryTail, resolveWorkflowInputWithWarning, type AliasRegistryLookup } from '../workflow/alias-resolver.js';
import { registryAliasLookup } from '../workflow/registry.js';

// The hook loads ../dist/... relative to its own file, so each package root is a temp copy of scripts/ with its own dist/.
// The built dist is compiled from the current sources. The fake dist proves the hook does not load dist without a variable.
const PACKAGE_ROOT = process.cwd();
const SLOW = 60_000;
const BUILD_TIMEOUT = 120_000;

// Variables that decide the hook's path. Each run clears them and sets only what it needs.
const ROUTING_VARS = [
  'OMC_ALIAS_RESOLVER_ENABLED',
  'OMC_WORKFLOW_REGISTRY',
  'OMC_DISABLE_ALIAS_RESOLVER',
  'OMC_ALIAS_WARNINGS',
  'OMC_ALIAS_WARNING_OPT_OUT',
  'OMC_ALIAS_NO_WARNING',
  'OMC_ALIAS_WARNINGS_DISABLED',
  'OMC_QUIET',
  'OMC_STATE_DIR',
  'OMC_JEV_LOG_DIR',
  'OMC_OFF_RECORD',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_PLUGIN_ROOT',
  'OMC_SKIP_HOOKS',
  'OMC_TEAM_WORKER',
];

// The same variables cleared for the in-process calls.
const IN_PROCESS_CLEARED: Record<string, string | undefined> = {
  OMC_STATE_DIR: undefined,
  OMC_QUIET: undefined,
  OMC_ALIAS_WARNINGS: undefined,
  OMC_ALIAS_WARNING_OPT_OUT: undefined,
  OMC_ALIAS_NO_WARNING: undefined,
  OMC_ALIAS_WARNINGS_DISABLED: undefined,
  OMC_DISABLE_ALIAS_RESOLVER: undefined,
};

interface HookOutput {
  continue?: boolean;
  suppressOutput?: boolean;
  systemMessage?: string;
}

const madeDirs: string[] = [];
let homeDir = '';

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  madeDirs.push(dir);
  return dir;
}

function makeRepo(prefix: string): string {
  const dir = makeDir(prefix);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function copyScripts(root: string): void {
  cpSync(join(PACKAGE_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
}

function runHook(
  packageRoot: string,
  prompt: string,
  options: { project: string; session?: string; env?: Record<string, string> },
): HookOutput {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, DISABLE_OMC: '' };
  for (const name of ROUTING_VARS) delete childEnv[name];
  Object.assign(childEnv, options.env ?? {});
  const result = spawnSync(process.execPath, [join(packageRoot, 'scripts', 'keyword-detector.mjs')], {
    cwd: options.project,
    encoding: 'utf-8',
    input: JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      cwd: options.project,
      session_id: options.session ?? 'alias-session',
      prompt,
    }),
    env: childEnv,
    timeout: 30000,
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim()) as HookOutput;
}

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(overrides)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

afterAll(() => {
  for (const dir of madeDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('alias warnings: the whole alias table', () => {
  it('shows no warning for any alias in the table, and a warning that does appear names a replacement that exists', async () => {
    // Importing the CLI parses argv unless the skip flag is set at import time (see session-transcript-commands.test.ts).
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../cli/index.js');
    vi.unstubAllEnvs();
    const cliCommands = buildProgram().commands.map((command) => command.name());
    const repo = makeRepo('alias-table-');
    const shownWarnings: string[] = [];
    const replacementExists = (canonical: string) => (canonical === 'omc-release'
      ? cliCommands.includes('release')
      : existsSync(join(PACKAGE_ROOT, 'skills', canonical, 'SKILL.md')));

    withEnv({ ...IN_PROCESS_CLEARED, OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_WORKFLOW_REGISTRY: undefined }, () => {
      for (const entry of ALIAS_REGISTRY) {
        if (entry.alias.toLowerCase() === entry.canonical.toLowerCase()) continue;
        const shown = resolveWorkflowInputWithWarning(entry.alias, undefined, repo, registryAliasLookup).warningToEmit;
        if (shown === null) continue;
        shownWarnings.push(entry.alias);
        expect(replacementExists(entry.canonical), `${entry.alias} -> ${entry.canonical}`).toBe(true);
      }
    });

    // Today no alias in the table is shown (release and psm are unwarned).
    expect(shownWarnings).toEqual([]);

    // Probe: an alias that is not unwarned gets a warning, and that warning names a replacement that exists.
    const probe: AliasRegistryLookup = (name) => (name === 'table-probe-alias'
      ? { alias: name, canonical: 'verify', tier0: 'verify', owner: 'test', description: 'probe', removalMilestone: 'test', isWorkflowAlias: true }
      : undefined);
    const probeRepo = makeRepo('alias-table-probe-');
    const probed = withEnv({ ...IN_PROCESS_CLEARED, OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_WORKFLOW_REGISTRY: undefined }, () =>
      resolveWorkflowInputWithWarning('table-probe-alias', undefined, probeRepo, probe).warningToEmit);
    expect(probed).toContain('"verify"');
    expect(replacementExists('verify')).toBe(true);
  }, SLOW);

  it('shows no warning for release or psm, with or without the registry lookup', () => {
    const repo = makeRepo('alias-table-unwarned-');
    withEnv({ ...IN_PROCESS_CLEARED, OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_WORKFLOW_REGISTRY: undefined }, () => {
      for (const alias of ['release', 'psm']) {
        expect(resolveWorkflowInputWithWarning(alias, undefined, repo).warningToEmit, alias).toBeNull();
        expect(resolveWorkflowInputWithWarning(alias, undefined, repo, registryAliasLookup).warningToEmit, alias).toBeNull();
      }
    });
  });

  it('still counts an unwarned alias use in telemetry', () => {
    const repo = makeRepo('alias-table-telemetry-');
    withEnv({ ...IN_PROCESS_CLEARED, OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_WORKFLOW_REGISTRY: undefined }, () => {
      resolveWorkflowInputWithWarning('release', undefined, repo, registryAliasLookup);
    });
    const events = readTelemetryTail(10, repo);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ normalized: 'release', warned: false, release: true });
  });

  it('records nothing while the resolver is off', () => {
    const repo = makeRepo('alias-table-off-');
    withEnv({ ...IN_PROCESS_CLEARED, OMC_ALIAS_RESOLVER_ENABLED: '0', OMC_WORKFLOW_REGISTRY: undefined }, () => {
      expect(resolveWorkflowInputWithWarning('verify', undefined, repo, registryAliasLookup).warningToEmit).toBeNull();
    });
    expect(readTelemetryTail(10, repo)).toEqual([]);
  });
});

describe('keyword detector: alias warning from the dist modules', () => {
  let builtRoot = '';
  let poisonRoot = '';
  let noDistRoot = '';

  beforeAll(async () => {
    homeDir = makeDir('alias-hook-home-');
    builtRoot = makeDir('alias-hook-built-');
    copyScripts(builtRoot);
    await esbuild.build({
      entryPoints: [
        join(PACKAGE_ROOT, 'src', 'workflow', 'alias-resolver.ts'),
        join(PACKAGE_ROOT, 'src', 'workflow', 'registry.ts'),
        join(PACKAGE_ROOT, 'src', 'lib', 'worktree-paths.ts'),
      ],
      outdir: join(builtRoot, 'dist'),
      outbase: join(PACKAGE_ROOT, 'src'),
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'node',
      target: 'node18',
      logLevel: 'silent',
    });

    // Same layout, but the alias module writes a sentinel when it is imported and returns a fixed warning.
    poisonRoot = makeDir('alias-hook-poison-');
    copyScripts(poisonRoot);
    mkdirSync(join(poisonRoot, 'dist', 'workflow'), { recursive: true });
    mkdirSync(join(poisonRoot, 'dist', 'lib'), { recursive: true });
    writeFileSync(
      join(poisonRoot, 'dist', 'workflow', 'alias-resolver.js'),
      "import { writeFileSync } from 'node:fs';\n" +
        "writeFileSync(process.env.ALIAS_HOOK_TEST_SENTINEL, 'loaded');\n" +
        "export function resolveWorkflowInputWithWarning() { return { warningToEmit: 'from the fake dist' }; }\n",
    );
    writeFileSync(join(poisonRoot, 'dist', 'workflow', 'registry.js'), 'export const registryAliasLookup = () => undefined;\n');
    writeFileSync(
      join(poisonRoot, 'dist', 'lib', 'worktree-paths.js'),
      'export function getWorktreeRoot() { return null; }\nexport function getGitTopLevel() { return null; }\n',
    );

    // No dist/ at all: the hook has to pass through.
    noDistRoot = makeDir('alias-hook-nodist-');
    copyScripts(noDistRoot);
  }, BUILD_TIMEOUT);

  const ON = { OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_WORKFLOW_REGISTRY: '1' };

  it('shows no warning for the plugin release command', () => {
    const output = runHook(builtRoot, '/oh-my-claudecode:release patch', { project: makeRepo('alias-hook-project-'), env: ON });
    expect(output.systemMessage).toBeUndefined();
  }, SLOW);

  it('shows no warning for release without the prefix when the user has no such command', () => {
    const output = runHook(builtRoot, '/release patch', { project: makeRepo('alias-hook-project-'), env: ON });
    expect(output.systemMessage).toBeUndefined();
  }, SLOW);

  it('shows no warning for psm, which the owner keeps', () => {
    const output = runHook(builtRoot, '/psm', { project: makeRepo('alias-hook-project-'), env: ON });
    expect(output.systemMessage).toBeUndefined();
  }, SLOW);

  it('does not treat the user own command as an OMC name, and still handles the prefixed one', () => {
    const repo = makeRepo('alias-hook-own-');
    mkdirSync(join(repo, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'commands', 'verify.md'), '# my own verify\n');
    const telemetry = join(repo, '.omc', 'state', 'alias-telemetry.jsonl');

    runHook(builtRoot, '/verify', { project: repo, env: { OMC_ALIAS_RESOLVER_ENABLED: '1' } });
    expect(existsSync(telemetry)).toBe(false);

    runHook(builtRoot, '/oh-my-claudecode:verify', { project: repo, env: { OMC_ALIAS_RESOLVER_ENABLED: '1' } });
    expect(existsSync(telemetry)).toBe(true);
  }, SLOW);

  it('writes alias state to the repository root when the session runs in a subdirectory', () => {
    const repo = makeRepo('alias-hook-subdir-');
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });

    runHook(builtRoot, '/verify', { project: sub, env: { OMC_ALIAS_RESOLVER_ENABLED: '1' } });
    expect(existsSync(join(repo, '.omc', 'state', 'alias-telemetry.jsonl'))).toBe(true);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  }, SLOW);

  it('writes no alias state in an off-record session, and writes it again once the session is not off-record', () => {
    const repo = makeRepo('alias-hook-offrecord-');
    const jevDir = join(homeDir, 'jev-off-record');
    const offEnv = { OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir };
    const telemetry = join(repo, '.omc', 'state', 'alias-telemetry.jsonl');

    runHook(builtRoot, 'omc: off-record', { project: repo, session: 'sid-off', env: { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevDir } });
    expect(existsSync(join(jevDir, 'off-record-seen'))).toBe(true);

    runHook(builtRoot, '/verify', { project: repo, session: 'sid-off', env: offEnv });
    expect(existsSync(telemetry)).toBe(false);

    runHook(builtRoot, '/verify', { project: repo, session: 'sid-on', env: offEnv });
    expect(existsSync(telemetry)).toBe(true);
  }, SLOW);

  it('writes nothing when the resolver is off, even with the registry on', () => {
    const repo = makeRepo('alias-hook-resolver-off-');
    runHook(builtRoot, '/verify', { project: repo, env: { OMC_ALIAS_RESOLVER_ENABLED: '0', OMC_WORKFLOW_REGISTRY: '1' } });
    expect(existsSync(join(repo, '.omc', 'state', 'alias-telemetry.jsonl'))).toBe(false);
  }, SLOW);

  it('does not change the output for an ordinary prompt when the variables are set', () => {
    const repo = makeRepo('alias-hook-plain-');
    const plain = runHook(builtRoot, 'please explain the layout', { project: repo, session: 'plain-off' });
    const withVariables = runHook(builtRoot, 'please explain the layout', { project: repo, session: 'plain-on', env: ON });
    expect(withVariables).toEqual(plain);
  }, SLOW);

  it('does not load dist without an explicit variable', () => {
    const repo = makeRepo('alias-hook-nodist-cmp-');
    const sentinel = join(makeDir('alias-hook-sentinel-'), 'loaded');
    const withoutDist = runHook(noDistRoot, '/psm', { project: repo, session: 'nodist-a' });
    const withDistNoVariable = runHook(poisonRoot, '/psm', { project: repo, session: 'nodist-b', env: { ALIAS_HOOK_TEST_SENTINEL: sentinel } });
    expect(existsSync(sentinel)).toBe(false);
    expect(withDistNoVariable).toEqual(withoutDist);
  }, SLOW);

  it('loads dist when a variable is set to 1, which the fake dist shows', () => {
    const sentinel = join(makeDir('alias-hook-sentinel-'), 'loaded');
    const output = runHook(poisonRoot, '/psm', {
      project: makeRepo('alias-hook-project-'),
      env: { ALIAS_HOOK_TEST_SENTINEL: sentinel, OMC_WORKFLOW_REGISTRY: '1' },
    });
    expect(existsSync(sentinel)).toBe(true);
    expect(output.systemMessage).toBe('from the fake dist');
  }, SLOW);

  it('passes through when dist is missing, with the variables on and off', () => {
    const repo = makeRepo('alias-hook-nodist-pass-');
    const off = runHook(noDistRoot, '/psm', { project: repo, session: 'pass-off' });
    const on = runHook(noDistRoot, '/psm', { project: repo, session: 'pass-on', env: ON });
    expect(on).toEqual(off);
  }, SLOW);
});
