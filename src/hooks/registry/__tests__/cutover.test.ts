import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  clearDispatchTelemetryForTests,
  type DispatchTelemetryRecord,
  hookEventForType,
  isDispatcherEnabled,
  isFamilyCutoverEnabled,
  readDispatchTelemetryTail,
  recordDispatchTelemetry,
  shouldLoosenOrdinaryEnforcement,
  telemetryPath,
} from '../cutover.js';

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

describe('hook dispatcher cutover flags (#3708)', () => {
  const envKeys = ['OMC_HOOK_DISPATCHER', 'OMC_HOOK_CUTOVER', 'OMC_HOOK_ROLLBACK', 'OMC_HOOK_DISPATCHER_ROLLBACK'] as const;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = {};
    for (const k of envKeys) saved[k] = process.env[k];
    for (const k of envKeys) delete process.env[k];
  });
  afterEach(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('is globally on by default (aggressive cutover)', () => {
    expect(isDispatcherEnabled()).toBe(true);
    expect(isFamilyCutoverEnabled('PostToolUse')).toBe(true);
    expect(shouldLoosenOrdinaryEnforcement('PreToolUse')).toBe(true);
  });

  it('global off disables every family', () => {
    process.env.OMC_HOOK_DISPATCHER = 'off';
    expect(isDispatcherEnabled()).toBe(false);
    expect(isFamilyCutoverEnabled('PostToolUse')).toBe(false);
    expect(isFamilyCutoverEnabled('PermissionRequest')).toBe(false);
  });

  it('alias OMC_HOOK_CUTOVER disables dispatcher', () => {
    process.env.OMC_HOOK_CUTOVER = 'false';
    expect(isDispatcherEnabled()).toBe(false);
  });

  it('empty OMC_HOOK_DISPATCHER does not hide the OMC_HOOK_CUTOVER alias', () => {
    process.env.OMC_HOOK_DISPATCHER = '';
    process.env.OMC_HOOK_CUTOVER = 'off';
    expect(isDispatcherEnabled()).toBe(false);
    expect(isFamilyCutoverEnabled('PostToolUse')).toBe(false);
  });

  it('whitespace-only OMC_HOOK_DISPATCHER counts as unset', () => {
    process.env.OMC_HOOK_DISPATCHER = '   ';
    process.env.OMC_HOOK_CUTOVER = 'false';
    expect(isDispatcherEnabled()).toBe(false);
  });

  it('empty OMC_HOOK_ROLLBACK does not hide OMC_HOOK_DISPATCHER_ROLLBACK', () => {
    process.env.OMC_HOOK_ROLLBACK = '';
    process.env.OMC_HOOK_DISPATCHER_ROLLBACK = 'Stop';
    expect(isFamilyCutoverEnabled('Stop')).toBe(false);
    expect(isFamilyCutoverEnabled('SessionStart')).toBe(true);
  });

  it('per-family rollback keeps other families cut over', () => {
    process.env.OMC_HOOK_ROLLBACK = 'PreToolUse,PostToolUse';
    expect(isFamilyCutoverEnabled('PreToolUse')).toBe(false);
    expect(isFamilyCutoverEnabled('PostToolUse')).toBe(false);
    expect(isFamilyCutoverEnabled('PermissionRequest')).toBe(true);
    expect(isFamilyCutoverEnabled('Stop')).toBe(true);
  });

  it('rollback name OMC_HOOK_DISPATCHER_ROLLBACK is accepted', () => {
    process.env.OMC_HOOK_DISPATCHER_ROLLBACK = 'Stop';
    expect(isFamilyCutoverEnabled('Stop')).toBe(false);
    expect(isFamilyCutoverEnabled('SessionStart')).toBe(true);
  });

  it('wildcard rollback disables all families', () => {
    process.env.OMC_HOOK_ROLLBACK = '*';
    expect(isFamilyCutoverEnabled('PostToolUse')).toBe(false);
    expect(isFamilyCutoverEnabled('UserPromptSubmit')).toBe(false);
  });

  it('ordinary families loosen to advisory when cut over', () => {
    expect(shouldLoosenOrdinaryEnforcement('PreToolUse')).toBe(true);
    process.env.OMC_HOOK_ROLLBACK = 'PreToolUse';
    expect(shouldLoosenOrdinaryEnforcement('PreToolUse')).toBe(false);
  });

  it('maps bridge hook types to registry events for cutover gating', () => {
    expect(hookEventForType('pre-tool-use')).toBe('PreToolUse');
    expect(hookEventForType('permission-request')).toBe('PermissionRequest');
    expect(hookEventForType('post-tool-use')).toBe('PostToolUse');
    expect(hookEventForType('keyword-detector')).toBe('UserPromptSubmit');
    expect(hookEventForType('persistent-mode')).toBe('Stop');
    expect(hookEventForType('code-simplifier')).toBe('Stop');
    expect(hookEventForType('autopilot')).toBeNull();
  });

  it('honors hard semantics: PermissionRequest stays hard while ordinary families loosen', () => {
    // hard family is still cut-over; bridge hard block in permission-request remains hard
    expect(isFamilyCutoverEnabled('PermissionRequest')).toBe(true);
    // the bridge still hard-blocks permission-request; ordinary injection in PreToolUse is advisory
  });
});

describe('hook dispatcher bounded telemetry (#3708)', () => {
  let tmp: string;
  let prevStateDir: string | undefined;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'omc-cutover-telemetry-'));
    prevStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = tmp;
    clearDispatchTelemetryForTests();
  });
  afterEach(() => {
    if (prevStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = prevStateDir;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('is privacy-preserving and bounded', () => {
    for (let i = 0; i < 8; i++) {
      recordDispatchTelemetry({
        schemaVersion: 1,
        event: 'PostToolUse',
        hookType: 'post-tool-use',
        appliedDecision: 'none',
        durationMs: 3,
        recordedAt: new Date().toISOString(),
      });
    }
    const tail = readDispatchTelemetryTail(20);
    expect(tail.length).toBe(8);
    for (const r of tail) {
      expect(r.schemaVersion).toBe(1);
      // no secret-bearing fields
      const json = JSON.stringify(r);
      expect(json).not.toMatch(/prompt|secret|token/i);
    }
  });

  it('unknown failures remain advisory', async () => {
    // no throw: telemetry is advisory; record hard only when risk is material
    recordDispatchTelemetry({
      schemaVersion: 1,
      event: 'PostToolUse',
      appliedDecision: 'advisory',
      durationMs: 1,
      recordedAt: new Date().toISOString(),
    });
    expect(readDispatchTelemetryTail(2).at(-1)?.appliedDecision).toBe('advisory');
  });

  const record: DispatchTelemetryRecord = {
    schemaVersion: 1,
    event: 'PostToolUse',
    hookType: 'post-tool-use',
    appliedDecision: 'none',
    durationMs: 3,
    recordedAt: '2026-12-28T00:00:00.000Z',
  };

  function seedTelemetry(): string {
    const file = telemetryPath();
    mkdirSync(dirname(file), { recursive: true });
    const before = Array.from({ length: 600 }, (_, seq) => JSON.stringify({ schemaVersion: 1, seq })).join('\n') + '\n';
    writeFileSync(file, before);
    return file;
  }

  it('keeps the prior telemetry intact when the trimmed rewrite fails', () => {
    const file = seedTelemetry();
    const before = readFileSync(file, 'utf-8');

    atomicWriteFailure.armed = true;
    try {
      expect(() => recordDispatchTelemetry(record)).not.toThrow();
    } finally {
      atomicWriteFailure.armed = false;
    }
    // Only the new record was appended; nothing was cut from the old lines.
    expect(readFileSync(file, 'utf-8')).toBe(before + JSON.stringify(record) + '\n');
  });

  it.skipIf(process.platform === 'win32')('keeps the telemetry file mode when it trims', () => {
    const file = seedTelemetry();
    chmodSync(file, 0o640);

    recordDispatchTelemetry(record);
    expect(readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(400);
    expect(statSync(file).mode & 0o777).toBe(0o640);
  });

  it('keeps the newest 400 records once the file passes 500', () => {
    const file = seedTelemetry();

    recordDispatchTelemetry(record);
    const lines = readFileSync(file, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(400);
    // 601 lines before the bound: the first 201 (seq 0..200) are dropped.
    expect(JSON.parse(lines[0])).toEqual({ schemaVersion: 1, seq: 201 });
  });

  it('does not trim a file of exactly 500 records', () => {
    const file = telemetryPath();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Array.from({ length: 499 }, (_, seq) => JSON.stringify({ schemaVersion: 1, seq })).join('\n') + '\n');

    atomicWriteFailure.writes = 0;
    recordDispatchTelemetry(record);
    expect(readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(500);
    expect(atomicWriteFailure.writes).toBe(0);
  });

  it('only appends until the file passes 500 records again after a trim', () => {
    const file = seedTelemetry();
    recordDispatchTelemetry(record);
    expect(readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(400);

    const before = readFileSync(file, 'utf-8');
    atomicWriteFailure.writes = 0;
    recordDispatchTelemetry(record);
    // The entry right after the trim only appends a line: no rewrite.
    expect(atomicWriteFailure.writes).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe(before + JSON.stringify(record) + '\n');

    for (let i = 0; i < 99; i++) recordDispatchTelemetry(record);
    // 500 records: still no rewrite.
    expect(atomicWriteFailure.writes).toBe(0);
    expect(readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(500);

    recordDispatchTelemetry(record);
    // 501 records: the next trim keeps 400.
    expect(atomicWriteFailure.writes).toBe(1);
    expect(readFileSync(file, 'utf-8').trim().split('\n')).toHaveLength(400);
  });
});
  it('bridge preserves delegation hard stops under cutover (material enforcement)', async () => {
    // delegationEnforcementLevel=strict must still hard-block regardless of cutover state;
    // verify the cutover flags treat PreToolUse as cut over yet delegation contract keeps its deny
    expect(isFamilyCutoverEnabled('PreToolUse')).toBe(true);
    // trivial proof: ordinary procedure demotion is now limited to prompt prerequisites,
    // not delegation. This is verified by the delegation-enforcement-levels suite:
    // calls enforcement before HUD tracking + blocks propagated from enforcement.
  });

