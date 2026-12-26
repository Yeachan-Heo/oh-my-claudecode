import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readTelemetryTail, resolveWorkflowAliasViaRegistry, resolveWorkflowInputWithWarning } from '../workflow/alias-resolver.js';
import { registryAliasLookup } from '../workflow/registry.js';

// The hook loads ../dist/workflow/*.js relative to its own file, so every package root here is a temp copy of scripts/
// with its own dist/. The built dist is compiled from the current sources; the fake dist proves the hook does not load it.
const PACKAGE_ROOT = process.cwd();
const SLOW = 30_000;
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
  'CLAUDE_PLUGIN_ROOT',
  'OMC_SKIP_HOOKS',
  'OMC_TEAM_WORKER',
];

interface HookOutput {
  continue?: boolean;
  suppressOutput?: boolean;
  systemMessage?: string;
}

const madeDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  madeDirs.push(dir);
  return dir;
}

function copyScripts(root: string): void {
  cpSync(join(PACKAGE_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
}

function runHook(
  packageRoot: string,
  prompt: string,
  options: { project: string; home: string; session?: string; env?: Record<string, string> },
): HookOutput {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: options.home, USERPROFILE: options.home, DISABLE_OMC: '' };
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

describe('keyword detector: alias warning from the dist modules', () => {
  let builtRoot = '';
  let poisonRoot = '';
  let noDistRoot = '';

  beforeAll(async () => {
    builtRoot = makeDir('alias-hook-built-');
    copyScripts(builtRoot);
    await esbuild.build({
      entryPoints: [join(PACKAGE_ROOT, 'src', 'workflow', 'alias-resolver.ts'), join(PACKAGE_ROOT, 'src', 'workflow', 'registry.ts')],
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
    writeFileSync(
      join(poisonRoot, 'dist', 'workflow', 'alias-resolver.js'),
      "import { writeFileSync } from 'node:fs';\n" +
        "writeFileSync(process.env.ALIAS_HOOK_TEST_SENTINEL, 'loaded');\n" +
        "export function resolveWorkflowInputWithWarning() { return { warningToEmit: 'from the fake dist' }; }\n",
    );
    writeFileSync(join(poisonRoot, 'dist', 'workflow', 'registry.js'), 'export const registryAliasLookup = () => undefined;\n');

    // No dist/ at all: the hook has to pass through.
    noDistRoot = makeDir('alias-hook-nodist-');
    copyScripts(noDistRoot);
  }, BUILD_TIMEOUT);

  it('warns once per session for /psm when OMC_ALIAS_RESOLVER_ENABLED=1', () => {
    const project = makeDir('alias-hook-project-');
    const home = makeDir('alias-hook-home-');
    const env = { OMC_ALIAS_RESOLVER_ENABLED: '1' };

    const first = runHook(builtRoot, '/psm', { project, home, env });
    expect(first.systemMessage).toContain('Alias "psm" is deprecated');
    expect(first.systemMessage).toContain('project-session-manager');

    const second = runHook(builtRoot, '/psm', { project, home, env });
    expect(second.systemMessage).toBeUndefined();
  }, SLOW);

  it('warns again in a different session', () => {
    const project = makeDir('alias-hook-project-');
    const home = makeDir('alias-hook-home-');
    const env = { OMC_ALIAS_RESOLVER_ENABLED: '1' };

    runHook(builtRoot, '/psm', { project, home, env, session: 'first-session' });
    const other = runHook(builtRoot, '/psm', { project, home, env, session: 'second-session' });
    expect(other.systemMessage).toContain('Alias "psm" is deprecated');
  }, SLOW);

  it('warns with OMC_WORKFLOW_REGISTRY=1 alone, since the resolver is on by default', () => {
    const output = runHook(builtRoot, '/psm', {
      project: makeDir('alias-hook-project-'),
      home: makeDir('alias-hook-home-'),
      env: { OMC_WORKFLOW_REGISTRY: '1' },
    });
    expect(output.systemMessage).toContain('Alias "psm" is deprecated');
  }, SLOW);

  it('keeps the fixed alias table when OMC_WORKFLOW_REGISTRY=0 and the resolver is on', () => {
    const output = runHook(builtRoot, '/psm', {
      project: makeDir('alias-hook-project-'),
      home: makeDir('alias-hook-home-'),
      env: { OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_WORKFLOW_REGISTRY: '0' },
    });
    expect(output.systemMessage).toContain('Alias "psm" is deprecated');
  }, SLOW);

  it('stays silent when the resolver is switched off, even with the registry on', () => {
    const off = runHook(builtRoot, '/psm', {
      project: makeDir('alias-hook-project-'),
      home: makeDir('alias-hook-home-'),
      env: { OMC_ALIAS_RESOLVER_ENABLED: '0', OMC_WORKFLOW_REGISTRY: '1' },
    });
    expect(off.systemMessage).toBeUndefined();

    const registryOff = runHook(builtRoot, '/psm', {
      project: makeDir('alias-hook-project-'),
      home: makeDir('alias-hook-home-'),
      env: { OMC_WORKFLOW_REGISTRY: '0' },
    });
    expect(registryOff.systemMessage).toBeUndefined();
  }, SLOW);

  it('does not warn for canonical or kept workflow names', () => {
    for (const prompt of ['/verify', '/team', '/autopilot']) {
      const output = runHook(builtRoot, prompt, {
        project: makeDir('alias-hook-project-'),
        home: makeDir('alias-hook-home-'),
        env: { OMC_ALIAS_RESOLVER_ENABLED: '1' },
      });
      expect(output.systemMessage, prompt).toBeUndefined();
    }
  }, SLOW);

  it('does not change the output when no alias variable is set', () => {
    const output = runHook(builtRoot, '/psm', { project: makeDir('alias-hook-project-'), home: makeDir('alias-hook-home-') });
    expect(output).toEqual({ continue: true, suppressOutput: true });
  }, SLOW);

  it('does not load the dist module without an explicit variable', () => {
    const sentinel = join(makeDir('alias-hook-sentinel-'), 'loaded');
    const output = runHook(poisonRoot, '/psm', {
      project: makeDir('alias-hook-project-'),
      home: makeDir('alias-hook-home-'),
      env: { ALIAS_HOOK_TEST_SENTINEL: sentinel },
    });
    expect(existsSync(sentinel)).toBe(false);
    expect(output).toEqual({ continue: true, suppressOutput: true });
  }, SLOW);

  it('loads the dist module when a variable is set to 1 (the fake dist is reached)', () => {
    const sentinel = join(makeDir('alias-hook-sentinel-'), 'loaded');
    const output = runHook(poisonRoot, '/psm', {
      project: makeDir('alias-hook-project-'),
      home: makeDir('alias-hook-home-'),
      env: { ALIAS_HOOK_TEST_SENTINEL: sentinel, OMC_WORKFLOW_REGISTRY: '1' },
    });
    expect(existsSync(sentinel)).toBe(true);
    expect(output.systemMessage).toBe('from the fake dist');
  }, SLOW);

  it('passes through when dist is missing', () => {
    const output = runHook(noDistRoot, '/psm', {
      project: makeDir('alias-hook-project-'),
      home: makeDir('alias-hook-home-'),
      env: { OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_WORKFLOW_REGISTRY: '1' },
    });
    expect(output).toEqual({ continue: true, suppressOutput: true });
  }, SLOW);
});

describe('alias resolver: registry seam', () => {
  it('serves psm through the registry, with the fixed table as fallback', () => {
    for (const registry of [undefined, '0']) {
      withEnv({ OMC_WORKFLOW_REGISTRY: registry, OMC_ALIAS_RESOLVER_ENABLED: undefined, OMC_STATE_DIR: undefined }, () => {
        const res = resolveWorkflowAliasViaRegistry('psm', registryAliasLookup);
        expect(res.isAlias).toBe(true);
        expect(res.canonical).toBe('project-session-manager');
      });
    }
  });

  it('does not redirect team or autopilot', () => {
    for (const name of ['team', 'autopilot']) {
      const res = resolveWorkflowAliasViaRegistry(name, registryAliasLookup);
      expect(res.isAlias, name).toBe(false);
    }
  });

  it('records no telemetry while the resolver is off, and does record it while on', () => {
    const worktree = makeDir('alias-resolver-worktree-');
    execFileSync('git', ['init', '-q'], { cwd: worktree });

    withEnv({ OMC_ALIAS_RESOLVER_ENABLED: '0', OMC_WORKFLOW_REGISTRY: undefined, OMC_STATE_DIR: undefined }, () => {
      const res = resolveWorkflowInputWithWarning('verify', undefined, worktree, registryAliasLookup);
      expect(res.warningToEmit).toBeNull();
    });
    expect(readTelemetryTail(10, worktree)).toEqual([]);

    withEnv({ OMC_ALIAS_RESOLVER_ENABLED: '1', OMC_WORKFLOW_REGISTRY: undefined, OMC_STATE_DIR: undefined }, () => {
      resolveWorkflowInputWithWarning('verify', undefined, worktree, registryAliasLookup);
    });
    expect(readTelemetryTail(10, worktree)).toHaveLength(1);
  });
});
