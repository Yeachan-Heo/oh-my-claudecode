/**
 * Ralph Step 7.7 (factcheck gate) contract: the step exists only behind the
 * raw `guards.factcheck.enabled` key, the afk case is a reported blocker, and
 * the example claims file in the skill passes the real runFactcheck.
 */

import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runFactcheck } from '../../src/hooks/factcheck/index.js';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const SKILL_PATH = join(REPO_ROOT, 'skills', 'ralph', 'SKILL.md');
const text = readFileSync(SKILL_PATH, 'utf-8');

const STEP_START = '7.7 **Factcheck gate**';
const STEP_END = '\n8. **On approval';
const GATE_PHRASE = '(only when the raw config sets `guards.factcheck.enabled` to `true`';

function factcheckStep(): string {
  const begin = text.indexOf(STEP_START);
  const end = text.indexOf(STEP_END);
  expect(begin, 'Step 7.7 exists').toBeGreaterThanOrEqual(0);
  expect(end, 'Step 8 follows Step 7.7').toBeGreaterThan(begin);
  return text.slice(begin, end);
}

function exampleClaims(): Record<string, unknown> {
  const marker = 'Example claims file:\n```json\n';
  const start = text.indexOf(marker);
  expect(start, 'skill carries an example claims file').toBeGreaterThanOrEqual(0);
  const bodyStart = start + marker.length;
  const bodyEnd = text.indexOf('\n```', bodyStart);
  expect(bodyEnd, 'example block is closed').toBeGreaterThan(bodyStart);
  return JSON.parse(text.slice(bodyStart, bodyEnd)) as Record<string, unknown>;
}

describe('ralph skill: Step 7.7 factcheck gate', () => {
  let isolatedConfigHome: string;

  beforeAll(() => {
    // Keep runFactcheck's loadConfig() off the developer's real user config.
    isolatedConfigHome = mkdtempSync(join(tmpdir(), 'ralph-factcheck-skill-'));
    vi.stubEnv('XDG_CONFIG_HOME', isolatedConfigHome);
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(isolatedConfigHome, { recursive: true, force: true });
  });

  it('starts with the enabled-key gate, so the step is absent without the key', () => {
    expect(factcheckStep().startsWith(STEP_START + ' ' + GATE_PHRASE)).toBe(true);
  });

  it('is the only place the skill mentions omc factcheck', () => {
    const step = factcheckStep();
    expect(step).toContain('omc factcheck --claims .omc/state/factcheck/claims.json');
    expect(text.replace(step, '')).not.toContain('omc factcheck');
  });

  it('names the afk refusal as a blocker, never as a pass', () => {
    const step = factcheckStep();
    expect(step).toContain('omc ralph afk');
    expect(step).toContain('report a blocker');
    expect(step).toContain('never record it as passed');
  });

  it('lists all four required gate keys', () => {
    const step = factcheckStep();
    for (const gate of [
      'selftest_ran',
      'goldens_ran',
      'sentinel_stop_smoke_ran',
      'shadow_leak_check_ran',
    ]) {
      expect(step, gate).toContain(gate);
    }
  });

  it('example claims file passes the real runFactcheck', () => {
    const claims = exampleClaims();
    // Paths in files_modified must exist under runtimeCwd; mode is pinned so
    // the cwd parity check (strict-only by default) does not depend on config.
    const result = runFactcheck(claims, { mode: 'quick', runtimeCwd: REPO_ROOT });
    expect(result.mismatches).toEqual([]);
    expect(result.verdict).toBe('PASS');
  });
});
