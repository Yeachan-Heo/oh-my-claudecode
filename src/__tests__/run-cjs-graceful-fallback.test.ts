import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'fs';
import { delimiter, join } from 'path';
import { tmpdir } from 'os';
import { execFileSync, spawnSync } from 'child_process';

const RUN_CJS_PATH = join(__dirname, '..', '..', 'scripts', 'run.cjs');
const NODE = process.execPath;
const runCjsModule = require('../../scripts/run.cjs');

/**
 * Regression tests for run.cjs graceful fallback when CLAUDE_PLUGIN_ROOT
 * points to a stale/deleted/broken plugin cache directory.
 *
 * See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/1007
 */
describe('run.cjs — graceful fallback for stale plugin paths', () => {
  let tmpDir: string;
  let fakeCacheBase: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'omc-run-cjs-test-'));
    fakeCacheBase = join(tmpDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    mkdirSync(fakeCacheBase, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function createFakeVersion(version: string, scripts: Record<string, string> = {}) {
    const versionDir = join(fakeCacheBase, version);
    const scriptsDir = join(versionDir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    for (const [name, content] of Object.entries(scripts)) {
      writeFileSync(join(scriptsDir, name), content);
    }
    return versionDir;
  }

  it('passes the session-lifetime host PID instead of the transient runner PID', () => {
    const output = join(tmpDir, 'owner.json');
    const target = join(tmpDir, 'owner-probe.cjs');
    writeFileSync(target, `require('node:fs').writeFileSync(process.env.OWNER_OUT, JSON.stringify({ owner: process.env.OMC_SESSION_OWNER_PID, parent: process.ppid }));`);
    const result = spawnSync(NODE, [RUN_CJS_PATH, target], {
      env: { ...process.env, OWNER_OUT: output },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    const probe = JSON.parse(readFileSync(output, 'utf8')) as { owner: string; parent: number };
    expect(Number(probe.owner)).toBe(process.pid);
    expect(Number(probe.owner)).not.toBe(probe.parent);
  });

  it('preserves an inherited session owner across runner supervisor layers', () => {
    const output = join(tmpDir, 'inherited-owner.json');
    const target = join(tmpDir, 'inherited-owner-probe.cjs');
    writeFileSync(target, `require('node:fs').writeFileSync(process.env.OWNER_OUT, process.env.OMC_SESSION_OWNER_PID);`);
    const result = spawnSync(NODE, [RUN_CJS_PATH, target], {
      env: { ...process.env, OWNER_OUT: output, OMC_SESSION_OWNER_PID: '424242' },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(output, 'utf8')).toBe('424242');
  });

  function runCjs(target: string, env: Record<string, string> = {}, args: string[] = []): { status: number; stdout: string; stderr: string } {
    const result = spawnSync(NODE, [RUN_CJS_PATH, target, ...args], {
      encoding: 'utf-8',
      env: {
        ...process.env,
        ...env,
      },
      timeout: 30000,
      input: '{}',
    });

    return {
      status: result.status ?? (result.error || result.signal ? 1 : 0),
      stdout: result.stdout || '',
      stderr: result.stderr || '',
    };
  }

  it('keeps UserPromptSubmit manifest timeouts aligned for prompt hooks', () => {
    const hooksJson = JSON.parse(readFileSync(join(__dirname, '..', '..', 'hooks', 'hooks.json'), 'utf-8'));
    const promptHooks = hooksJson.hooks.UserPromptSubmit.flatMap((entry: any) => entry.hooks);

    const hookText = (hook: { command?: string; args?: string[] }) => [hook.command, ...(hook.args ?? [])].join(' ');
    const keywordDetector = promptHooks.find((hook: any) => hookText(hook).includes('keyword-detector.mjs'));
    const skillInjector = promptHooks.find((hook: any) => hookText(hook).includes('skill-injector.mjs'));

    expect(keywordDetector?.timeout).toBe(30);
    expect(skillInjector?.timeout).toBe(120);

    const hooksDoc = readFileSync(join(__dirname, '..', '..', 'docs', 'HOOKS.md'), 'utf-8');
    const referenceDoc = readFileSync(join(__dirname, '..', '..', 'docs', 'REFERENCE.md'), 'utf-8');

    expect(hooksDoc).toContain('| `keyword-detector.mjs` | Detects magic keywords and invokes the corresponding skill | 30s outer host fuse; 8s trusted Worker limit |');
    expect(hooksDoc).toContain('| `skill-injector.mjs` | Injects skill prompts, and the media context when `OMC_MEDIA_UNDERSTANDING=1` and, when its switches are set, the top-of-mind block (see below) | 120s outer host fuse; 12s trusted Worker limit, lifted to 120s while `OMC_MEDIA_UNDERSTANDING=1` |');
    expect(hooksDoc).toContain('A command that never reaches `run.cjs` can consume its full outer fuse: 30s for `keyword-detector.mjs`, and 120s for `skill-injector.mjs`');
    expect(referenceDoc).toContain('| **UserPromptSubmit**   | `keyword-detector.mjs`, `skill-injector.mjs`');
    expect(referenceDoc).toContain('30s outer fuse per command, 120s for skill-injector; 8s, 12s trusted Worker limits');
    expect(referenceDoc).toContain('A command that never starts the runner can take the entire 30s per-command fuse');
  });

  it('caps only trusted prompt Worker execution without extending lower manifest limits', () => {
    const trustedPluginRoot = join(__dirname, '..', '..');
    const policyProbe = `
      const runner = require(process.argv[1]);
      const root = process.argv[2];
      const keyword = require('node:path').join(root, 'scripts', 'keyword-detector.mjs');
      const skill = require('node:path').join(root, 'scripts', 'skill-injector.mjs');
      const outer = { event: 'UserPromptSubmit', timeoutMs: 30000 };
      const lower = { event: 'UserPromptSubmit', timeoutMs: 5000 };
      process.stdout.write(JSON.stringify([
        runner.resolveTrustedWorkerTimeoutMs(keyword, outer),
        runner.resolveTrustedWorkerTimeoutMs(skill, outer),
        runner.resolveTrustedWorkerTimeoutMs(keyword, lower),
        runner.resolveGenericTimeoutMs(outer),
      ]));
    `;
    const values = JSON.parse(execFileSync(NODE, ['-e', policyProbe, RUN_CJS_PATH, trustedPluginRoot], {
      encoding: 'utf-8',
    }));

    expect(values).toEqual([8000, 12000, 4000, 27000]);
  });

  it('lifts the skill-injector Worker cap to the media budget only while OMC_MEDIA_UNDERSTANDING=1', () => {
    const trustedPluginRoot = join(__dirname, '..', '..');
    const policyProbe = `
      const runner = require(process.argv[1]);
      const root = process.argv[2];
      const skill = require('node:path').join(root, 'scripts', 'skill-injector.mjs');
      const outer = { event: 'UserPromptSubmit', timeoutMs: 120000 };
      process.stdout.write(JSON.stringify(runner.resolveTrustedWorkerTimeoutMs(skill, outer)));
    `;
    const run = (media?: string): number => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.OMC_MEDIA_UNDERSTANDING;
      if (media !== undefined) env.OMC_MEDIA_UNDERSTANDING = media;
      return JSON.parse(execFileSync(NODE, ['-e', policyProbe, RUN_CJS_PATH, trustedPluginRoot], { encoding: 'utf-8', env }));
    };
    expect(run()).toBe(12000);
    expect(run('0')).toBe(12000);
    const lifted = run('1');
    expect(lifted).toBeGreaterThanOrEqual(110_000);
    expect(lifted).toBeLessThanOrEqual(120_000);
  });

  it('exits 0 when no target argument is provided', () => {
    try {
      execFileSync(NODE, [RUN_CJS_PATH], {
        encoding: 'utf-8',
        timeout: 5000,
      });
      // If it exits 0, this succeeds
    } catch (err: any) {
      // Should not throw — exit 0 expected
      expect(err.status).toBe(0);
    }
  });

  it('exits 0 when target script does not exist (stale CLAUDE_PLUGIN_ROOT)', () => {
    const staleVersion = join(fakeCacheBase, '4.2.14');
    const staleTarget = join(staleVersion, 'scripts', 'persistent-mode.mjs');

    // Do NOT create the version directory — simulates deleted cache
    const result = runCjs(staleTarget, {
      CLAUDE_PLUGIN_ROOT: staleVersion,
    });

    // Must exit 0, not propagate MODULE_NOT_FOUND
    expect(result.status).toBe(0);
  });

  it('falls back to latest version when target version is missing', () => {
    const markerPath = join(tmpDir, 'hook-ok.txt');
    // Create a valid latest version with the target script
    const _latestDir = createFakeVersion('4.4.5', {
      'test-hook.cjs': `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(markerPath)}, "hook-ok"); process.exit(0);`,
    });

    // Target points to a non-existent old version
    const staleVersion = join(fakeCacheBase, '4.2.14');
    const staleTarget = join(staleVersion, 'scripts', 'test-hook.cjs');

    const result = runCjs(staleTarget, {
      CLAUDE_PLUGIN_ROOT: staleVersion,
    });

    // Should find the script in 4.4.5 and run it successfully
    expect(result.status).toBe(0);
    expect(readFileSync(markerPath, 'utf-8')).toBe('hook-ok');
  });

  it('falls back to latest version when multiple versions exist', () => {
    const markerPath = join(tmpDir, 'version-picked.txt');
    // Create two valid versions
    createFakeVersion('4.4.3', {
      'test-hook.cjs': `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(markerPath)}, "from-4.4.3"); process.exit(0);`,
    });
    createFakeVersion('4.4.5', {
      'test-hook.cjs': `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(markerPath)}, "from-4.4.5"); process.exit(0);`,
    });

    // Target points to a deleted old version
    const staleVersion = join(fakeCacheBase, '4.2.14');
    const staleTarget = join(staleVersion, 'scripts', 'test-hook.cjs');

    const result = runCjs(staleTarget, {
      CLAUDE_PLUGIN_ROOT: staleVersion,
    });

    // Should pick the highest version (4.4.5)
    expect(result.status).toBe(0);
    expect(readFileSync(markerPath, 'utf-8')).toBe('from-4.4.5');
  });

  it('resolves target through symlinked version directory', () => {
    const markerPath = join(tmpDir, 'symlink-hit.txt');
    // Create a real latest version
    const _latestDir = createFakeVersion('4.4.5', {
      'test-hook.cjs': `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(markerPath)}, "via-symlink"); process.exit(0);`,
    });

    // Create a symlink from old version to latest
    const symlinkVersion = join(fakeCacheBase, '4.4.3');
    symlinkSync('4.4.5', symlinkVersion);

    // Target uses the symlinked version
    const target = join(symlinkVersion, 'scripts', 'test-hook.cjs');

    const result = runCjs(target, {
      CLAUDE_PLUGIN_ROOT: symlinkVersion,
    });

    expect(result.status).toBe(0);
    expect(readFileSync(markerPath, 'utf-8')).toBe('via-symlink');
  });

  it('runs target normally when path is valid (fast path)', () => {
    const markerPath = join(tmpDir, 'direct-hit.txt');
    const versionDir = createFakeVersion('4.4.5', {
      'test-hook.cjs': `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(markerPath)}, "direct-ok"); process.exit(0);`,
    });

    const target = join(versionDir, 'scripts', 'test-hook.cjs');

    const result = runCjs(target, {
      CLAUDE_PLUGIN_ROOT: versionDir,
    });

    expect(result.status).toBe(0);
    expect(readFileSync(markerPath, 'utf-8')).toBe('direct-ok');
  });

  it('exits 0 when no CLAUDE_PLUGIN_ROOT is set and target is missing', () => {
    const result = runCjs('/nonexistent/path/to/hook.mjs', {
      CLAUDE_PLUGIN_ROOT: '',
    });

    expect(result.status).toBe(0);
  });

  it('exits 0 when cache base has no valid version directories', () => {
    const staleVersion = join(fakeCacheBase, '4.2.14');
    const staleTarget = join(staleVersion, 'scripts', 'test-hook.cjs');

    // Cache base exists but has no version directories
    const result = runCjs(staleTarget, {
      CLAUDE_PLUGIN_ROOT: staleVersion,
    });

    expect(result.status).toBe(0);
  });

  it('exits 0 when fallback versions exist but lack the specific script', () => {
    // Create a version that does NOT have the target script
    createFakeVersion('4.4.5', {
      'other-hook.cjs': '#!/usr/bin/env node\nprocess.exit(0);',
    });

    const staleVersion = join(fakeCacheBase, '4.2.14');
    const staleTarget = join(staleVersion, 'scripts', 'test-hook.cjs');

    const result = runCjs(staleTarget, {
      CLAUDE_PLUGIN_ROOT: staleVersion,
    });

    // No version has test-hook.cjs, so exit 0 gracefully
    expect(result.status).toBe(0);
  });

  it('uses an inner timeout below the hooks.json outer budget so wrapped hooks fail open with output', () => {
    const pluginRoot = join(tmpDir, 'plugin-root');
    const scriptsDir = join(pluginRoot, 'scripts');
    const hooksDir = join(pluginRoot, 'hooks');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(hooksDir, { recursive: true });

    const slowTarget = join(scriptsDir, 'slow-stop-hook.cjs');
    writeFileSync(
      slowTarget,
      'setTimeout(() => { process.stdout.write("slow-stop-done\\n"); process.exit(0); }, 3000);',
    );
    writeFileSync(
      join(hooksDir, 'hooks.json'),
      JSON.stringify({
        hooks: {
          Stop: [
            {
              matcher: '',
              hooks: [
                {
                  type: 'command',
                  command: 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/slow-stop-hook.cjs',
                  timeout: 2,
                },
              ],
            },
          ],
        },
      }, null, 2),
    );

    const startedAt = Date.now();
    const result = runCjs(slowTarget, {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('slow-stop-done');
    const innerMs = runCjsModule.resolveGenericTimeoutMs({ timeoutMs: 2000, event: 'Stop' });
    expect(result.stderr).toContain(`[run.cjs] Hook slow-stop-hook.cjs timed out after ${innerMs}ms; exiting fail-open.`);
    expect(result.stderr).not.toContain('timed out after 2000ms');
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('uses prompt-scoped inner timeout cushions for UserPromptSubmit hooks', () => {
    const pluginRoot = join(tmpDir, 'prompt-plugin-root');
    const scriptsDir = join(pluginRoot, 'scripts');
    const hooksDir = join(pluginRoot, 'hooks');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(hooksDir, { recursive: true });

    const tenSecondTarget = join(scriptsDir, 'prompt-ten.cjs');
    const fifteenSecondTarget = join(scriptsDir, 'prompt-fifteen.cjs');
    writeFileSync(
      tenSecondTarget,
      'setTimeout(() => { process.stdout.write("prompt-ten-done\\n"); process.exit(0); }, 9000);',
    );
    writeFileSync(
      fifteenSecondTarget,
      'setTimeout(() => { process.stdout.write("prompt-fifteen-done\\n"); process.exit(0); }, 13000);',
    );
    writeFileSync(
      join(hooksDir, 'hooks.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              matcher: '',
              hooks: [
                {
                  type: 'command',
                  command: 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/prompt-ten.cjs',
                  timeout: 10,
                },
                {
                  type: 'command',
                  command: 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/prompt-fifteen.cjs',
                  timeout: 15,
                },
              ],
            },
          ],
        },
      }, null, 2),
    );

    const tenStartedAt = Date.now();
    const tenResult = runCjs(tenSecondTarget, {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
    });
    const tenElapsedMs = Date.now() - tenStartedAt;

    expect(tenResult.status).toBe(0);
    expect(tenResult.stdout).not.toContain('prompt-ten-done');
    expect(tenResult.stderr).toBe('');
    expect(tenElapsedMs).toBeGreaterThanOrEqual(7500);
    expect(tenElapsedMs).toBeLessThan(10000);

    const fifteenStartedAt = Date.now();
    const fifteenResult = runCjs(fifteenSecondTarget, {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
    });
    const fifteenElapsedMs = Date.now() - fifteenStartedAt;

    expect(fifteenResult.status).toBe(0);
    expect(fifteenResult.stdout).not.toContain('prompt-fifteen-done');
    expect(fifteenResult.stderr).toBe('');
    expect(fifteenElapsedMs).toBeGreaterThanOrEqual(11500);
    expect(fifteenElapsedMs).toBeLessThan(15000);
  });

  it('keeps the existing 500ms inner timeout cushion for non-prompt hooks', () => {
    const pluginRoot = join(tmpDir, 'non-prompt-plugin-root');
    const scriptsDir = join(pluginRoot, 'scripts');
    const hooksDir = join(pluginRoot, 'hooks');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(hooksDir, { recursive: true });

    const slowTarget = join(scriptsDir, 'non-prompt-slow.cjs');
    writeFileSync(
      slowTarget,
      'setTimeout(() => { process.stdout.write("non-prompt-done\\n"); process.exit(0); }, 3000);',
    );
    writeFileSync(
      join(hooksDir, 'hooks.json'),
      JSON.stringify({
        hooks: {
          Stop: [
            {
              matcher: '',
              hooks: [
                {
                  type: 'command',
                  command: 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/non-prompt-slow.cjs',
                  timeout: 2,
                },
              ],
            },
          ],
        },
      }, null, 2),
    );

    const startedAt = Date.now();
    const result = runCjs(slowTarget, {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('non-prompt-done');
    const innerMs = runCjsModule.resolveGenericTimeoutMs({ timeoutMs: 2000, event: 'Stop' });
    expect(result.stderr).toContain(`[run.cjs] Hook non-prompt-slow.cjs timed out after ${innerMs}ms; exiting fail-open.`);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('keeps prompt hook timeout diagnostics quiet by default and visible in hook debug mode', () => {
    const pluginRoot = join(tmpDir, 'prompt-debug-plugin-root');
    const scriptsDir = join(pluginRoot, 'scripts');
    const hooksDir = join(pluginRoot, 'hooks');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(hooksDir, { recursive: true });

    const slowTarget = join(scriptsDir, 'prompt-debug-slow.cjs');
    writeFileSync(
      slowTarget,
      'setTimeout(() => { process.stdout.write("prompt-debug-done\\n"); process.exit(0); }, 3000);',
    );
    writeFileSync(
      join(hooksDir, 'hooks.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              matcher: '',
              hooks: [
                {
                  type: 'command',
                  command: 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/prompt-debug-slow.cjs',
                  timeout: 1,
                },
              ],
            },
          ],
        },
      }, null, 2),
    );

    const quietResult = runCjs(slowTarget, {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
    });
    const debugResult = runCjs(slowTarget, {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      OMC_DEBUG_HOOKS: '1',
    });

    expect(quietResult.status).toBe(0);
    expect(quietResult.stdout).not.toContain('prompt-debug-done');
    expect(quietResult.stderr).toBe('');
    expect(debugResult.status).toBe(0);
    expect(debugResult.stdout).not.toContain('prompt-debug-done');
    const innerMs = runCjsModule.resolveGenericTimeoutMs({ timeoutMs: 1000, event: 'UserPromptSubmit' });
    expect(debugResult.stderr).toContain(`[run.cjs] Hook prompt-debug-slow.cjs timed out after ${innerMs}ms; exiting fail-open.`);
  });
});

describe('run.cjs trusted hook Worker selection', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'omc-trusted-run-cjs-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function createTrustedPlugin(root: string, scripts: Record<string, string>, event = 'UserPromptSubmit', timeout = 10) {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'hooks'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'run.cjs'), '// plugin-root marker');
    for (const [name, contents] of Object.entries(scripts)) writeFileSync(join(root, 'scripts', name), contents);
    for (const expectedScript of [
      'git-guardrails.mjs',
      'keyword-detector.mjs',
      'skill-injector.mjs',
      'pre-tool-enforcer.mjs',
      'post-tool-verifier.mjs',
      'project-memory-posttool.mjs',
      'post-tool-rules-injector.mjs',
      'post-tool-directory-context-injector.mjs',
    ]) {
      const expectedPath = join(root, 'scripts', expectedScript);
      if (!existsSync(expectedPath)) writeFileSync(expectedPath, 'process.exit(0);');
    }
    writeFileSync(join(root, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: {
        [event]: [{ matcher: '', hooks: Object.keys(scripts).map(name => ({
          type: 'command',
          command: `node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/${name}`,
          timeout,
        })) }],
      },
    }));
  }

  function run(target: string, env: Record<string, string> = {}, args: string[] = [], input = '{}') {
    const result = spawnSync(NODE, [RUN_CJS_PATH, target, ...args], {
      encoding: 'utf-8',
      env: { ...process.env, ...env },
      input,
      timeout: 30000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { status: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' };
  }

  const workerProbe = "import { isMainThread } from 'node:worker_threads'; process.stdin.on('end', () => process.stdout.write(isMainThread ? 'child' : 'worker')); process.stdin.resume();";

  it('uses a Worker only for an exact canonical prompt script below the configured trusted root', () => {
    const root = join(tmpDir, 'trusted-root');
    const target = join(root, 'scripts', 'keyword-detector.mjs');
    createTrustedPlugin(root, { 'keyword-detector.mjs': workerProbe });

    const result = run(target, { CLAUDE_PLUGIN_ROOT: root });

    expect(result).toMatchObject({ status: 0, stdout: 'worker' });
  });

  it.each([
    ['git-guardrails.mjs', 'PreToolUse'],
    ['pre-tool-enforcer.mjs', 'PreToolUse'],
    ['post-tool-verifier.mjs', 'PostToolUse'],
    ['project-memory-posttool.mjs', 'PostToolUse'],
    ['post-tool-rules-injector.mjs', 'PostToolUse'],
    ['computer-guard.mjs', 'PreToolUse'],
  ])('uses a Worker for exact trusted per-tool hook %s', (script, event) => {
    const root = join(tmpDir, `${script}-root`);
    const target = join(root, 'scripts', script);
    createTrustedPlugin(root, { [script]: workerProbe }, event);

    expect(run(target, { CLAUDE_PLUGIN_ROOT: root })).toMatchObject({ status: 0, stdout: 'worker' });
  });

  it.each([
    ['context-guard-stop.mjs', 'Stop'],
    ['text-toolcall-guard.mjs', 'Stop'],
    ['pre-compact.mjs', 'PreCompact'],
    ['permission-handler.mjs', 'PermissionRequest'],
  ])('uses a Worker for exact trusted lightweight hook %s', (script, event) => {
    const root = join(tmpDir, `${script}-lightweight-root`);
    const target = join(root, 'scripts', script);
    createTrustedPlugin(root, { [script]: workerProbe }, event);

    expect(run(target, { CLAUDE_PLUGIN_ROOT: root })).toMatchObject({ status: 0, stdout: 'worker' });
  });

  it('codeSimplifierPreCheck exits unless the global config enables codeSimplifier', () => {
    const omcHome = join(tmpDir, 'cs-precheck-home');
    const config = join(omcHome, 'config.json');
    const target = '/plugin/scripts/code-simplifier.mjs';
    const env = { OMC_HOME: omcHome };
    mkdirSync(omcHome, { recursive: true });
    expect(runCjsModule.codeSimplifierPreCheck(target, env)).toBe(0);
    writeFileSync(config, '{ not json');
    expect(runCjsModule.codeSimplifierPreCheck(target, env)).toBe(0);
    writeFileSync(config, JSON.stringify({ codeSimplifier: { enabled: false } }));
    expect(runCjsModule.codeSimplifierPreCheck(target, env)).toBe(0);
    writeFileSync(config, JSON.stringify({ codeSimplifier: { enabled: true } }));
    expect(runCjsModule.codeSimplifierPreCheck(target, env)).toBeNull();
    expect(runCjsModule.codeSimplifierPreCheck('/plugin/scripts/budget-guard.mjs', env)).toBeNull();
  });

  it('codeSimplifierPreCheck agrees with the hook reading global-omc-config.mjs', async () => {
    // @ts-expect-error the global OMC config is a standalone hook-safe JavaScript module
    const { readGlobalOmcConfig, isCodeSimplifierEnabled } = await import('../../scripts/lib/global-omc-config.mjs');
    const bodies: Array<string | undefined> = [undefined, '{ not json', JSON.stringify({ codeSimplifier: { enabled: true } })];
    const previous = process.env.OMC_HOME;
    try {
      bodies.forEach((body, index) => {
        const omcHome = join(tmpDir, `cs-drift-${index}`);
        mkdirSync(omcHome, { recursive: true });
        if (body !== undefined) writeFileSync(join(omcHome, 'config.json'), body);
        process.env.OMC_HOME = omcHome;
        const hookEnabled = isCodeSimplifierEnabled(readGlobalOmcConfig());
        expect(runCjsModule.codeSimplifierPreCheck('/plugin/scripts/code-simplifier.mjs', { OMC_HOME: omcHome })).toBe(hookEnabled ? null : 0);
      });
    } finally {
      if (previous === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = previous;
    }
  });

  it('budgetGuardPreCheck runs budget-guard only when it has a job', () => {
    const target = '/plugin/scripts/budget-guard.mjs';
    // No positive token limit: the hook exits here, persistent-mode keeps the ledger.
    expect(runCjsModule.budgetGuardPreCheck(target, {})).toBe(0);
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_BUDGET_ENFORCE: 'shadow' })).toBe(0);
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_RUN_BUDGET_TOKENS: '0' })).toBe(0);
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_RUN_BUDGET_TOKENS: 'abc' })).toBe(0);
    // A positive token limit: the hook enforces it.
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_RUN_BUDGET_TOKENS: '1000' })).toBeNull();
    // OMC_STOP_PRIMARY=1 runs it through the dispatcher, even with the enforcement off.
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_STOP_PRIMARY: '1' })).toBeNull();
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_BUDGET_ENFORCE: 'off' })).toBe(0);
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_BUDGET_ENFORCE: 'off', OMC_STOP_PRIMARY: '1' })).toBeNull();
    // With persistent-mode or stop-continuation skipped, budget-guard keeps the ledger.
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_SKIP_HOOKS: 'persistent-mode' })).toBeNull();
    expect(runCjsModule.budgetGuardPreCheck(target, { OMC_SKIP_HOOKS: 'auto-commit, stop-continuation' })).toBeNull();
  });

  it('codeSimplifierPreCheck follows readGlobalOmcConfig without OMC_HOME', async () => {
    // @ts-expect-error the global OMC config is a standalone hook-safe JavaScript module
    const { readGlobalOmcConfig, isCodeSimplifierEnabled } = await import('../../scripts/lib/global-omc-config.mjs');
    const enabled = JSON.stringify({ codeSimplifier: { enabled: true } });
    const disabled = JSON.stringify({ codeSimplifier: { enabled: false } });
    // XDG cases only exist where the config root is XDG_CONFIG_HOME; win32 and darwin read HOME/.omc alone.
    const cases = [
      { xdg: false, files: { '.omc/config.json': enabled } },
      { xdg: true, files: { 'xdg/omc/config.json': enabled } },
      { xdg: true, files: { 'xdg/omc/config.json': disabled, '.omc/config.json': enabled } },
    ];
    const keys = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'OMC_HOME'] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    const xdgSupported = process.platform !== 'win32' && process.platform !== 'darwin';
    try {
      cases.forEach(({ xdg, files }, index) => {
        if (xdg && !xdgSupported) return;
        const home = join(tmpDir, `compat-home-${index}`);
        for (const [relative, body] of Object.entries(files)) {
          mkdirSync(join(home, relative, '..'), { recursive: true });
          writeFileSync(join(home, relative), body);
        }
        process.env.HOME = home;
        process.env.USERPROFILE = home;
        process.env.XDG_CONFIG_HOME = join(home, 'xdg');
        delete process.env.OMC_HOME;
        const hookEnabled = isCodeSimplifierEnabled(readGlobalOmcConfig());
        expect(runCjsModule.codeSimplifierPreCheck('/plugin/scripts/code-simplifier.mjs', { ...process.env })).toBe(hookEnabled ? null : 0);
      });
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  it('skips code-simplifier with an empty continue when the global config disables it', () => {
    const root = join(tmpDir, 'code-simplifier-disabled-root');
    const target = join(root, 'scripts', 'code-simplifier.mjs');
    const marker = join(tmpDir, 'code-simplifier-disabled-ran.txt');
    createTrustedPlugin(root, { 'code-simplifier.mjs': "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(marker) + ", 'ran'); process.stdout.write('child');" }, 'Stop');
    const omcHome = join(root, 'omc-home');
    mkdirSync(omcHome, { recursive: true });
    writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ codeSimplifier: { enabled: false } }));

    expect(run(target, { CLAUDE_PLUGIN_ROOT: root, OMC_HOME: omcHome })).toMatchObject({ status: 0, stdout: '{"continue":true}\n' });
    expect(existsSync(marker)).toBe(false);
  });

  it('skips budget-guard with empty stdout when OMC_BUDGET_ENFORCE is off', () => {
    const root = join(tmpDir, 'budget-off-root');
    const target = join(root, 'scripts', 'budget-guard.mjs');
    const marker = join(tmpDir, 'budget-off-ran.txt');
    createTrustedPlugin(root, { 'budget-guard.mjs': "import { writeFileSync } from 'node:fs'; writeFileSync(" + JSON.stringify(marker) + ", 'ran'); process.stdout.write('child');" }, 'Stop');

    expect(run(target, { CLAUDE_PLUGIN_ROOT: root, OMC_BUDGET_ENFORCE: 'off' })).toMatchObject({ status: 0, stdout: '' });
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ['budget-guard.mjs', 'Stop'],
    ['workflow-drift-guard.mjs', 'Stop'],
    ['code-simplifier.mjs', 'Stop'],
  ])('keeps %s on the generic child path, not a Worker', (script, event) => {
    const root = join(tmpDir, `${script}-child-root`);
    const target = join(root, 'scripts', script);
    createTrustedPlugin(root, { [script]: workerProbe }, event);

    // code-simplifier.mjs starts its child only while the global config enables codeSimplifier.
    const omcHome = join(root, 'omc-home');
    mkdirSync(omcHome, { recursive: true });
    writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }));
    expect(run(target, { CLAUDE_PLUGIN_ROOT: root, OMC_HOME: omcHome, OMC_BUDGET_ENFORCE: 'shadow', OMC_RUN_BUDGET_TOKENS: '1000' })).toMatchObject({ status: 0, stdout: 'child' });
  });

  it('keeps the real budget-guard exit code 2 and stderr when it blocks', () => {
    const root = join(__dirname, '..', '..');
    const target = join(root, 'scripts', 'budget-guard.mjs');
    const fixture = join(tmpDir, 'budget-guard-fixture');
    const transcript = join(fixture, 'transcript.jsonl');
    mkdirSync(join(fixture, '.omc', 'state'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: fixture, stdio: 'ignore' });
    writeFileSync(join(fixture, '.omc', 'state', 'ralph-state.json'), JSON.stringify({ active: true, session_id: 'budget-test' }));
    writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 700, output_tokens: 350 } } })}\n`);

    const result = run(target, {
      CLAUDE_PLUGIN_ROOT: root,
      OMC_BUDGET_ENFORCE: 'active',
      OMC_RUN_BUDGET_TOKENS: '1000',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
    }, [], JSON.stringify({ cwd: fixture, transcript_path: transcript }));

    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('Run budget exhausted');
    expect(result.stderr).toContain('105%');
  });

  it.skipIf(process.platform === 'win32')('fails open within the hook timeout when a git state-root probe stalls', () => {
    const root = join(__dirname, '..', '..');
    const target = join(root, 'scripts', 'budget-guard.mjs');
    const fixture = join(tmpDir, 'budget-guard-slow-probe');
    const fakeBin = join(tmpDir, 'stalled-git-bin');
    const transcript = join(fixture, 'transcript.jsonl');
    mkdirSync(join(fixture, '.omc', 'state'), { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'git'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    writeFileSync(join(fixture, '.omc', 'state', 'ralph-state.json'), JSON.stringify({ active: true, session_id: 'budget-test' }));
    writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 700, output_tokens: 350 } } })}\n`);

    const started = Date.now();
    const result = run(target, {
      CLAUDE_PLUGIN_ROOT: root,
      PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
      OMC_BUDGET_ENFORCE: 'active',
      OMC_RUN_BUDGET_TOKENS: '1000',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
    }, [], JSON.stringify({ cwd: fixture, transcript_path: transcript }));

    expect(result.status, result.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThan(12000);
  });

  // The timeout hooks/hooks.json declares for one script, in milliseconds.
  function manifestTimeoutMs(script: string): number {
    const hooks = JSON.parse(readFileSync(join(__dirname, '..', '..', 'hooks', 'hooks.json'), 'utf-8')).hooks as Record<
      string,
      Array<{ hooks: Array<{ command: string; args?: string[]; timeout: number }> }>
    >;
    for (const groups of Object.values(hooks)) {
      for (const group of groups) {
        for (const hook of group.hooks) {
          if ([hook.command, ...(hook.args ?? [])].join(' ').endsWith(`/scripts/${script}`)) return hook.timeout * 1000;
        }
      }
    }
    throw new Error(`${script} has no hooks.json entry`);
  }

  it.each([
    ['workflow-drift-guard.mjs', 'All done, everything is fixed and ready to merge.'],
    ['code-simplifier.mjs', 'Done.'],
  ])('fails open within its manifest timeout when git stalls for %s', (script, message) => {
    if (process.platform === 'win32') return;
    const root = join(__dirname, '..', '..');
    const target = join(root, 'scripts', script);
    const fixture = join(tmpDir, `stalled-git-${script}`);
    const fakeBin = join(tmpDir, `stalled-git-bin-${script}`);
    // A .git entry makes the state-root probe run git instead of skipping it.
    mkdirSync(join(fixture, '.git'), { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    const omcHome = join(tmpDir, `stalled-git-omc-home-${script}`);
    mkdirSync(omcHome, { recursive: true });
    writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }));
    writeFileSync(join(fakeBin, 'git'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });

    const started = Date.now();
    const result = run(target, {
      CLAUDE_PLUGIN_ROOT: root,
      PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
      OMC_HOME: omcHome,
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
    }, [], JSON.stringify({ cwd: fixture, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: message }));
    const elapsed = Date.now() - started;

    expect(result.status, result.stderr).toBe(0);
    expect(elapsed).toBeLessThan(manifestTimeoutMs(script));
  });

  it('executes the real post-tool verifier entrypoint inside its trusted Worker', () => {
    const root = join(__dirname, '..', '..');
    const target = join(root, 'scripts', 'post-tool-verifier.mjs');
    const home = join(tmpDir, 'real-verifier-home');
    const configDir = join(home, '.claude');
    const input = JSON.stringify({
      session_id: 'real-worker-session',
      cwd: root,
      tool_name: 'Read',
      tool_input: { file_path: join(root, 'package.json') },
      tool_response: 'ok',
    });

    const result = run(target, {
      CLAUDE_PLUGIN_ROOT: root,
      CLAUDE_CONFIG_DIR: configDir,
      HOME: home,
      USERPROFILE: home,
      OMC_QUIET: '1',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
    }, [], input);

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ continue: true });
    const stats = JSON.parse(readFileSync(join(configDir, '.session-stats.json'), 'utf8'));
    expect(stats.sessions['real-worker-session']).toMatchObject({
      tool_counts: { Read: 1 },
      total_calls: 1,
    });
  });

  it('rejects a trusted per-tool pathname registered under the wrong event', () => {
    const root = join(tmpDir, 'wrong-event-root');
    const target = join(root, 'scripts', 'project-memory-posttool.mjs');
    createTrustedPlugin(root, { 'project-memory-posttool.mjs': workerProbe }, 'PreToolUse');

    expect(run(target, { CLAUDE_PLUGIN_ROOT: root })).toMatchObject({ status: 0, stdout: 'child' });
  });

  it('rejects same-basename outside-root, extra-argument, and nonprompt candidates to the generic child path', () => {
    const root = join(tmpDir, 'trusted-root');
    const outside = join(tmpDir, 'outside', 'scripts', 'keyword-detector.mjs');
    createTrustedPlugin(root, { 'keyword-detector.mjs': workerProbe });
    mkdirSync(join(tmpDir, 'outside', 'scripts'), { recursive: true });
    writeFileSync(outside, workerProbe);

    expect(run(outside, { CLAUDE_PLUGIN_ROOT: root })).toMatchObject({ status: 0, stdout: 'child' });
    expect(run(join(root, 'scripts', 'keyword-detector.mjs'), { CLAUDE_PLUGIN_ROOT: root }, ['extra']))
      .toMatchObject({ status: 0, stdout: 'child' });

    const nonPromptRoot = join(tmpDir, 'nonprompt-root');
    const nonPromptTarget = join(nonPromptRoot, 'scripts', 'keyword-detector.mjs');
    createTrustedPlugin(nonPromptRoot, { 'keyword-detector.mjs': workerProbe }, 'Stop');
    expect(run(nonPromptTarget, { CLAUDE_PLUGIN_ROOT: nonPromptRoot })).toMatchObject({ status: 0, stdout: 'child' });
  });

  it('selects only exact trusted SessionEnd scripts for in-process execution', () => {
    const root = join(tmpDir, 'session-end-root');
    const target = join(root, 'scripts', 'session-end.mjs');
    const outside = join(tmpDir, 'outside', 'scripts', 'session-end.mjs');
    createTrustedPlugin(root, { 'session-end.mjs': 'export async function runSessionEndHook() {}' }, 'SessionEnd');
    mkdirSync(join(tmpDir, 'outside', 'scripts'), { recursive: true });
    writeFileSync(outside, 'export async function runSessionEndHook() {}');
    const probe = `
      const runner = require(process.argv[1]);
      const target = process.argv[2];
      const trustedRoot = process.argv[3];
      process.stdout.write(JSON.stringify([
        Boolean(runner.resolveTrustedSessionEndTarget({ targetPath: target, trustedPluginRoot: trustedRoot }, [])),
        Boolean(runner.resolveTrustedSessionEndTarget({ targetPath: target, trustedPluginRoot: trustedRoot }, ['extra'])),
        Boolean(runner.resolveTrustedSessionEndTarget({ targetPath: process.argv[4], trustedPluginRoot: trustedRoot }, [])),
        Boolean(runner.resolveTrustedSessionEndTarget({ targetPath: target, trustedPluginRoot: null }, [])),
      ]));
    `;
    expect(JSON.parse(execFileSync(NODE, ['-e', probe, RUN_CJS_PATH, target, root, outside], { encoding: 'utf-8' })))
      .toEqual([true, false, false, false]);
  });

  it('rejects an exact SessionEnd pathname that escapes its trusted root through a symlink', () => {
    if (process.platform === 'win32') return;
    const root = join(tmpDir, 'session-end-symlink-root');
    const target = join(root, 'scripts', 'session-end.mjs');
    const outside = join(tmpDir, 'outside-session-end.mjs');
    createTrustedPlugin(root, {
      'session-end.mjs': 'export async function runSessionEndHook() {}',
    }, 'SessionEnd');
    writeFileSync(outside, 'export async function runSessionEndHook() {}');
    rmSync(target);
    symlinkSync(outside, target);
    const probe = `const runner = require(process.argv[1]); process.stdout.write(String(Boolean(
      runner.resolveTrustedSessionEndTarget({ targetPath: process.argv[2], trustedPluginRoot: process.argv[3] }, []))));`;
    expect(execFileSync(NODE, ['-e', probe, RUN_CJS_PATH, target, root], { encoding: 'utf-8' })).toBe('false');
  });

  it('rejects a lexical trusted-root path that escapes through a symlink', () => {
    if (process.platform === 'win32') return;
    const root = join(tmpDir, 'trusted-root');
    const outsideDir = join(tmpDir, 'outside');
    createTrustedPlugin(root, { 'keyword-detector.mjs': workerProbe });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'keyword-detector.mjs'), workerProbe);
    rmSync(join(root, 'scripts', 'keyword-detector.mjs'));
    symlinkSync(join(outsideDir, 'keyword-detector.mjs'), join(root, 'scripts', 'keyword-detector.mjs'));

    expect(run(join(root, 'scripts', 'keyword-detector.mjs'), { CLAUDE_PLUGIN_ROOT: root }))
      .toMatchObject({ status: 0, stdout: 'child' });
  });

  it('trusts only the explicitly selected canonical stale-cache sibling root', () => {
    const cacheBase = join(tmpDir, 'cache');
    const staleRoot = join(cacheBase, '4.2.0');
    const selectedRoot = join(cacheBase, '4.3.0');
    createTrustedPlugin(selectedRoot, { 'keyword-detector.mjs': workerProbe });

    const result = run(join(staleRoot, 'scripts', 'keyword-detector.mjs'), { CLAUDE_PLUGIN_ROOT: staleRoot });

    expect(result).toMatchObject({ status: 0, stdout: 'worker' });
  });

  it('preserves nonzero Worker failures and buffers normal output exactly once', () => {
    const root = join(tmpDir, 'trusted-root');
    const target = join(root, 'scripts', 'keyword-detector.mjs');
    createTrustedPlugin(root, {
      'keyword-detector.mjs': "process.stdout.write('once'); process.stderr.write('error'); process.exit(7);",
    });

    const result = run(target, { CLAUDE_PLUGIN_ROOT: root });

    expect(result.status).toBe(7);
    expect(result.stdout).toBe('once');
    expect(result.stderr).toBe('error');
  });

  it('flushes large Worker stdout and stderr byte-for-byte before exit', () => {
    const root = join(tmpDir, 'trusted-root');
    const target = join(root, 'scripts', 'keyword-detector.mjs');
    const stdout = 'o'.repeat(2 * 1024 * 1024);
    const stderr = 'e'.repeat(2 * 1024 * 1024);
    createTrustedPlugin(root, {
      'keyword-detector.mjs': `process.stdin.on('end', () => { process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); }); process.stdin.resume();`,
    });

    const result = run(target, { CLAUDE_PLUGIN_ROOT: root });

    expect(result).toMatchObject({ status: 0, stdout, stderr });
  });

  it.each([
    ['syntax failure', 'const = ;', 'SyntaxError'],
    ['import failure', "import './missing-worker-dependency.mjs';", 'missing-worker-dependency'],
    ['uncaught failure', "throw new Error('uncaught worker sentinel');", 'uncaught worker sentinel'],
  ])('preserves Worker %s diagnostics once with a nonzero status', (_label, source, diagnostic) => {
    const root = join(tmpDir, 'trusted-root');
    const target = join(root, 'scripts', 'keyword-detector.mjs');
    createTrustedPlugin(root, { 'keyword-detector.mjs': source });

    const result = run(target, { CLAUDE_PLUGIN_ROOT: root });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(diagnostic);
    expect(result.stderr.split(diagnostic).length - 1).toBe(1);
  });

  it('terminates synchronous and async handle hangs fail-open without late output', () => {
    const root = join(tmpDir, 'trusted-root');
    const target = join(root, 'scripts', 'keyword-detector.mjs');
    const startedMarker = join(tmpDir, 'worker-started');
    createTrustedPlugin(root, {
      'keyword-detector.mjs': `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(startedMarker)}, process.env.HANG_KIND); if (process.env.HANG_KIND === 'sync') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); setInterval(() => {}, 1000); setTimeout(() => process.stdout.write('late'), 20);`,
    }, 'UserPromptSubmit', 2);

    const quiet = run(target, { CLAUDE_PLUGIN_ROOT: root, HANG_KIND: 'sync' });
    expect(quiet).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(readFileSync(startedMarker, 'utf-8')).toBe('sync');

    const debug = run(target, { CLAUDE_PLUGIN_ROOT: root, HANG_KIND: 'async', OMC_DEBUG_HOOKS: '1' });
    expect(debug.status).toBe(0);
    expect(debug.stdout).toBe('');
    expect(debug.stderr).toContain('Hook keyword-detector.mjs timed out after 1000ms; exiting fail-open.');
    expect(readFileSync(startedMarker, 'utf-8')).toBe('async');
  });

  it('terminates a timed-out trusted per-tool Worker without late protocol output', () => {
    const root = join(tmpDir, 'per-tool-timeout-root');
    const target = join(root, 'scripts', 'pre-tool-enforcer.mjs');
    createTrustedPlugin(
      root,
      {
        'pre-tool-enforcer.mjs': "setTimeout(() => process.stdout.write('late'), 20); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
      },
      'PreToolUse',
      1,
    );

    const result = run(target, { CLAUDE_PLUGIN_ROOT: root });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Hook pre-tool-enforcer.mjs timed out after 500ms; exiting fail-open.');
  });
});
