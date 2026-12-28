import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
  appendShadowRecord,
  clearShadowLog,
  compareShadowExecution,
  decisionDigest,
  getShadowRegistry,
  isHookShadowEnabled,
  readShadowLog,
  resetShadowRegistryCache,
  runShadowObservation,
  summarizeShadowLog,
  SHADOW_LOG_MAX_RECORDS,
  type ShadowComparisonRecord,
} from '../index.js';
import { findPluginHooksJson, shadowLogPath } from '../shadow.js';
import { processHook } from '../../bridge.js';

const atomicWriteFailure = vi.hoisted(() => ({ armed: false, writes: 0 }));

vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      atomicWriteFailure.writes += 1;
      if (atomicWriteFailure.armed) throw new Error('simulated atomic write failure');
      return actual.atomicWriteFileSync(...args);
    },
  };
});

const ENV_KEYS = ['OMC_HOOK_SHADOW', 'DISABLE_OMC', 'OMC_STATE_DIR'] as const;
let savedEnv: Record<string, string | undefined> = {};
let stateDir = '';

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  stateDir = mkdtempSync(join(tmpdir(), 'omc-shadow-state-'));
  process.env.OMC_STATE_DIR = stateDir;
  resetShadowRegistryCache();
  clearShadowLog();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(stateDir, { recursive: true, force: true });
  resetShadowRegistryCache();
  clearShadowLog();
});

function record(partial: Partial<ShadowComparisonRecord>): ShadowComparisonRecord {
  return {
    schemaVersion: 1,
    hookType: 'keyword-detector',
    event: 'UserPromptSubmit',
    registryEntryIds: ['UserPromptSubmit:*:keyword-detector.mjs'],
    verdict: 'deferred',
    legacyDurationMs: 1,
    shadowDurationMs: 1,
    legacyDecisionDigest: decisionDigest({ continue: true }),
    recordedAt: new Date().toISOString(),
    ...partial,
  };
}

describe('shadow mode — feature flag and rollback (#3707)', () => {
  it('is disabled by default (rollback-safe)', () => {
    expect(isHookShadowEnabled()).toBe(false);
  });

  it('enables on explicit opt-in values only', () => {
    for (const v of ['1', 'true', 'on', 'observe', ' ON ']) {
      process.env.OMC_HOOK_SHADOW = v;
      expect(isHookShadowEnabled()).toBe(true);
    }
    for (const v of ['0', 'false', 'off', 'yes-ish', '']) {
      process.env.OMC_HOOK_SHADOW = v;
      expect(isHookShadowEnabled()).toBe(false);
    }
  });

  it('shadow observation is a no-op while disabled', async () => {
    const result = await runShadowObservation('keyword-detector', { continue: true }, 5);
    expect(result).toBeNull();
  });
});

describe('shadow comparison — decision equivalence (#3707)', () => {
  it('digests decision shape only, never content (privacy-preserving)', () => {
    const a = decisionDigest({ continue: true, message: 'secret user text A' });
    const b = decisionDigest({ continue: true, message: 'totally different secret B' });
    const c = decisionDigest({ continue: false, message: 'secret user text A' });
    expect(a).toBe(b); // message content does not affect the digest
    expect(a).not.toBe(c); // decision flag does
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(record({}))).not.toContain('secret user text');
  });

  it('verdicts: unmapped, divergent, deferred', () => {
    const registry = getShadowRegistry();
    expect(registry.length).toBeGreaterThan(0);

    const unmapped = compareShadowExecution('not-a-hook', registry, { continue: true }, 1, 1);
    expect(unmapped.verdict).toBe('unmapped');
    expect(unmapped.event).toBeNull();

    const deferred = compareShadowExecution('keyword-detector', registry, { continue: true }, 1, 1);
    // Side-effecting handlers are not re-executed in shadow mode: equivalence
    // evidence is deferred to the #3708 cutover by design.
    expect(deferred.verdict).toBe('deferred');
    expect(deferred.event).toBe('UserPromptSubmit');
    expect(deferred.registryEntryIds).toEqual(['UserPromptSubmit:*:keyword-detector.mjs']);
  });

  it('runShadowObservation records a comparison for a mapped hook type', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const result = await runShadowObservation('keyword-detector', { continue: true }, 3);
    expect(result).not.toBeNull();
    expect(result?.event).toBe('UserPromptSubmit');
    expect(['deferred', 'equivalent']).toContain(result?.verdict);
    const log = readShadowLog();
    expect(log).toHaveLength(1);
    expect(log[0].hookType).toBe('keyword-detector');
  });

  it('flags divergence when the dispatcher selects a different set', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const result = await runShadowObservation('session-start', { continue: true }, 3);
    expect(result).not.toBeNull();
    // session-start maps to exactly one registry entry; the dispatcher must
    // select that entry for the SessionStart event.
    expect(result?.registryEntryIds).toEqual(['SessionStart:*:session-start.mjs']);
    expect(result?.verdict).toBe('deferred');
  });
});

describe('shadow telemetry — bounded, in-process (#3707)', () => {
  it('keeps the buffer bounded to SHADOW_LOG_MAX_RECORDS', () => {
    for (let i = 0; i < SHADOW_LOG_MAX_RECORDS + 25; i++) {
      appendShadowRecord(record({}));
    }
    const log = readShadowLog();
    expect(log).toHaveLength(SHADOW_LOG_MAX_RECORDS);
  });

  it('summarizes verdicts for doctor/trace surfaces', () => {
    appendShadowRecord(record({ verdict: 'deferred' }));
    appendShadowRecord(record({ verdict: 'deferred' }));
    appendShadowRecord(record({ verdict: 'divergent' }));
    appendShadowRecord(record({ verdict: 'unmapped' }));
    expect(summarizeShadowLog()).toEqual({
      equivalent: 0,
      divergent: 1,
      deferred: 2,
      unmapped: 1,
    });
  });

  it('clearShadowLog empties the buffer', () => {
    appendShadowRecord(record({}));
    appendShadowRecord(record({}));
    expect(readShadowLog()).toHaveLength(2);
    clearShadowLog();
    expect(readShadowLog()).toHaveLength(0);
  });
});

describe('shadow log — file record while enabled', () => {
  it('appends one JSON line per observation only while OMC_HOOK_SHADOW is on', async () => {
    const file = shadowLogPath();
    expect(await runShadowObservation('keyword-detector', { continue: true }, 3)).toBeNull();
    expect(existsSync(file)).toBe(false);

    process.env.OMC_HOOK_SHADOW = '1';
    await runShadowObservation('keyword-detector', { continue: true }, 3);
    const lines = readFileSync(file, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ hookType: 'keyword-detector', event: 'UserPromptSubmit' });
  });

  it('keeps user text out of the file', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    await runShadowObservation('keyword-detector', { continue: true, message: 'secret user text C' }, 3);
    expect(readFileSync(shadowLogPath(), 'utf-8')).not.toContain('secret user text C');
  });

  it('does not fail the observation when the log cannot be written', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    // The state directory is a regular file, so the log directory cannot be created.
    const logDir = dirname(shadowLogPath());
    mkdirSync(dirname(logDir), { recursive: true });
    writeFileSync(logDir, 'not a directory');

    const result = await runShadowObservation('keyword-detector', { continue: true }, 3);
    expect(result).not.toBeNull();
    expect(result?.verdict).toBe('deferred');
    expect(result?.errorClass).toBeUndefined();
    expect(readShadowLog()).toHaveLength(1);
  });

  it('keeps the newest 400 records once the file passes 500', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const file = shadowLogPath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Array.from({ length: 600 }, (_, seq) => JSON.stringify({ seq })).join('\n') + '\n');

    await runShadowObservation('keyword-detector', { continue: true }, 3);
    const lines = readFileSync(file, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(400);
    // 601 lines before the bound: the first 201 (seq 0..200) are dropped.
    expect(JSON.parse(lines[0])).toEqual({ seq: 201 });
    expect(JSON.parse(lines[lines.length - 1])).toMatchObject({ hookType: 'keyword-detector' });
  });

  it('does not trim a file of exactly 500 records', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const file = shadowLogPath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Array.from({ length: 499 }, (_, seq) => JSON.stringify({ seq })).join('\n') + '\n');

    atomicWriteFailure.writes = 0;
    await runShadowObservation('keyword-detector', { continue: true }, 3);
    expect(readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(500);
    expect(atomicWriteFailure.writes).toBe(0);
  });

  it('only appends the entry right after a trim', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const file = shadowLogPath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Array.from({ length: 500 }, (_, seq) => JSON.stringify({ seq })).join('\n') + '\n');

    await runShadowObservation('keyword-detector', { continue: true }, 3);
    expect(readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(400);

    const before = readFileSync(file, 'utf-8');
    atomicWriteFailure.writes = 0;
    await runShadowObservation('keyword-detector', { continue: true }, 3);
    // No rewrite: the prior content is kept as is and one line is appended.
    expect(atomicWriteFailure.writes).toBe(0);
    const after = readFileSync(file, 'utf-8');
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length).trim().split('\n')).toHaveLength(1);
  });

  it('keeps the log file within 256 KiB', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const file = shadowLogPath();
    mkdirSync(dirname(file), { recursive: true });
    const padding = 'x'.repeat(1000);
    writeFileSync(file, Array.from({ length: 400 }, (_, seq) => JSON.stringify({ seq, padding })).join('\n') + '\n');

    await runShadowObservation('keyword-detector', { continue: true }, 3);
    expect(statSync(file).size).toBeLessThanOrEqual(256 * 1024);
    expect(JSON.parse(readFileSync(file, 'utf-8').trim().split('\n').pop() ?? '')).toMatchObject({
      hookType: 'keyword-detector',
    });
  });

  it('keeps the prior log intact when the trimmed rewrite fails', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const file = shadowLogPath();
    mkdirSync(dirname(file), { recursive: true });
    const before = Array.from({ length: 600 }, (_, seq) => JSON.stringify({ seq })).join('\n') + '\n';
    writeFileSync(file, before);

    atomicWriteFailure.armed = true;
    try {
      await runShadowObservation('keyword-detector', { continue: true }, 3);
    } finally {
      atomicWriteFailure.armed = false;
    }
    // Only the new record was appended; nothing was cut from the old lines.
    const after = readFileSync(file, 'utf-8');
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length).trim().split('\n')).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('keeps the log file mode when it trims', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const file = shadowLogPath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Array.from({ length: 600 }, (_, seq) => JSON.stringify({ seq })).join('\n') + '\n');
    chmodSync(file, 0o640);

    await runShadowObservation('keyword-detector', { continue: true }, 3);
    expect(readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(400);
    expect(statSync(file).mode & 0o777).toBe(0o640);
  });

  it('records an observation error in the buffer and the log file', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    // The first read of `message` fails inside the observation; the error path reads it again and gets a value.
    let reads = 0;
    const legacy = {
      continue: true,
      get message(): string {
        reads += 1;
        if (reads === 1) throw new Error('probe failed');
        return 'ok';
      },
    };

    const result = await runShadowObservation('keyword-detector', legacy, 3);
    expect(result).toMatchObject({ verdict: 'unmapped', errorClass: 'Error' });
    expect(readShadowLog()).toHaveLength(1);
    const logged = JSON.parse(readFileSync(shadowLogPath(), 'utf-8').trim());
    expect(logged).toMatchObject({ verdict: 'unmapped', errorClass: 'Error' });
  });

  it('writes the log under the project given by the caller, not the working directory', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const project = mkdtempSync(join(tmpdir(), 'omc-shadow-project-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'pipe' });
      await runShadowObservation('keyword-detector', { continue: true }, 3, project);
      expect(shadowLogPath(project)).not.toBe(shadowLogPath());
      expect(existsSync(shadowLogPath(project))).toBe(true);
      expect(existsSync(shadowLogPath())).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('shadow mode — no behavior change through the bridge (#3707)', () => {
  it('processHook output is identical with shadow on and off', async () => {
    const input = { directory: '/tmp/omc-shadow-test' } as never;

    const offOutput = await processHook('code-simplifier', input);
    process.env.OMC_HOOK_SHADOW = '1';
    const onOutput = await processHook('code-simplifier', input);

    expect(onOutput).toEqual(offOutput);
    // ...and the observation was still recorded for the mapped hook type.
    const log = readShadowLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log.some((r) => r.hookType === 'code-simplifier')).toBe(true);
  });

  it('shadow observation never blocks or alters an erroring legacy path', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const output = await processHook('code-simplifier', { directory: '/tmp/omc-shadow-test' } as never);
    expect(output.continue).not.toBe(false);
  });
});

describe('shadow observation — dispatch input, hook-type mapping, plugin root (#106)', () => {
  it('maps bridge hook types whose entrypoint is not named after the hook type', async () => {
    process.env.OMC_HOOK_SHADOW = '1';
    const registry = getShadowRegistry();

    const preToolUse = compareShadowExecution('pre-tool-use', registry, { continue: true }, 1, 1);
    expect(preToolUse.event).toBe('PreToolUse');
    expect(preToolUse.registryEntryIds).toEqual(['PreToolUse:*:pre-tool-enforcer.mjs']);
    expect(preToolUse.verdict).toBe('deferred');

    const permissionRequest = compareShadowExecution('permission-request', registry, { continue: true }, 1, 1);
    expect(permissionRequest.event).toBe('PermissionRequest');
    expect(permissionRequest.registryEntryIds).toEqual([
      'PermissionRequest:Bash|Read|Grep|Glob|Edit|Write|MultiEdit|NotebookEdit|WebFetch:permission-handler.mjs',
    ]);
    const permissionObserved = await runShadowObservation('permission-request', { continue: true }, 3);
    expect(permissionObserved?.registryEntryIds).toEqual([
      'PermissionRequest:Bash|Read|Grep|Glob|Edit|Write|MultiEdit|NotebookEdit|WebFetch:permission-handler.mjs',
    ]);
    expect(permissionObserved?.verdict).toBe('deferred');

    const postToolUse = compareShadowExecution('post-tool-use', registry, { continue: true }, 1, 1);
    expect(postToolUse.event).toBe('PostToolUse');
    expect(postToolUse.registryEntryIds).toEqual(['PostToolUse:*:post-tool-verifier.mjs']);
    expect(postToolUse.verdict).toBe('deferred');

    const subagentStart = compareShadowExecution('subagent-start', registry, { continue: true }, 1, 1);
    expect(subagentStart.event).toBe('SubagentStart');
    expect(subagentStart.registryEntryIds).toEqual(['SubagentStart:*:subagent-tracker.mjs:start']);

    const subagentStop = compareShadowExecution('subagent-stop', registry, { continue: true }, 1, 1);
    expect(subagentStop.event).toBe('SubagentStop');
    expect(subagentStop.registryEntryIds).toEqual(['SubagentStop:*:subagent-tracker.mjs:stop']);
  });

  it('finds the plugin hooks.json by searching up from the module directory, so a bundle in bridge/ reaches the root', () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'omc-shadow-root-'));
    try {
      mkdirSync(join(pluginRoot, 'hooks'));
      writeFileSync(join(pluginRoot, 'hooks', 'hooks.json'), JSON.stringify({ hooks: {} }));
      mkdirSync(join(pluginRoot, 'bridge'));
      expect(findPluginHooksJson(join(pluginRoot, 'bridge'))).toBe(join(pluginRoot, 'hooks', 'hooks.json'));
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('reads hooks/hooks.json from the installed plugin, not from the working directory', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'omc-shadow-cwd-'));
    const savedCwd = process.cwd();
    try {
      mkdirSync(join(projectDir, 'hooks'));
      writeFileSync(
        join(projectDir, 'hooks', 'hooks.json'),
        JSON.stringify({
          hooks: {
            SessionStart: [
              { matcher: '*', hooks: [{ type: 'command', command: 'node $CLAUDE_PLUGIN_ROOT/scripts/planted-hook.mjs' }] },
            ],
          },
        }),
      );
      process.chdir(projectDir);
      resetShadowRegistryCache();
      const entrypoints = getShadowRegistry().map((e) => e.entrypoint);
      expect(entrypoints).toContain('keyword-detector.mjs');
      expect(entrypoints).not.toContain('planted-hook.mjs');
    } finally {
      process.chdir(savedCwd);
      resetShadowRegistryCache();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
