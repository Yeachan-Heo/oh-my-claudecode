import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { AFK_INCLUDE_USER_SETTINGS_ENV } from '../spawn-next.js';
import {
  planChainEnqueue,
  readChainLedger,
  readProjectRoutes,
  sessionEndOutcome,
  factoryStateDir,
} from '../chain-enqueuer.js';
import { acquireChainSlot, releaseChainSlot, readChainStopMarker, DAILY_CHAIN_LIMIT, type ChainSlotPermit } from '../guardrails.js';

const tempRoots: string[] = [];

beforeEach(() => vi.stubEnv(AFK_INCLUDE_USER_SETTINGS_ENV, '0'));

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-chain-enqueuer-'));
  tempRoots.push(dir);
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
  tempRoots.length = 0;
  vi.unstubAllEnvs();
});

function writeLedger(directory: string, sessionId: string, ledger: Record<string, unknown>): void {
  const dir = factoryStateDir(directory);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `chain-${sessionId}.json`), JSON.stringify(ledger), 'utf8');
}

function writeProjectRoutes(directory: string, table: Record<string, unknown>): void {
  const omcDir = join(directory, '.omc');
  mkdirSync(omcDir, { recursive: true });
  writeFileSync(join(omcDir, 'factory-routes.json'), JSON.stringify(table), 'utf8');
}

function writeCheckEvidence(directory: string, sessionId: string, checks: Array<{ name: string; passed: boolean }> = [{ name: 'vitest', passed: true }]): void {
  const dir = join(directory, '.omc', 'state', 'runs', 'evidence');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sessionId}-checks.json`),
    JSON.stringify({ sessionId, checks, completedAt: new Date().toISOString() }),
    'utf8',
  );
}

function readDecisions(directory: string): Array<Record<string, unknown>> {
  const path = join(factoryStateDir(directory), 'chain-decisions.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('sessionEndOutcome', () => {
  it('maps a clean exit or a headless completion to success and everything else to failed', () => {
    expect(sessionEndOutcome('prompt_input_exit')).toBe('success');
    expect(sessionEndOutcome('logout')).toBe('success');
    // Headless runs that complete normally report 'other'.
    expect(sessionEndOutcome('other')).toBe('success');
    expect(sessionEndOutcome('clear')).toBe('failed');
    // Fail-closed: unknown reasons halt the chain.
    expect(sessionEndOutcome('crash')).toBe('failed');
  });
});

describe('readChainLedger / readProjectRoutes', () => {
  it('returns null for a missing, malformed, or traversal session id', () => {
    const dir = tempDir();
    expect(readChainLedger(dir, 'sess-a')).toBeNull();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    expect(readChainLedger(dir, 'sess-a')).toEqual({ intentId: 'intent-a' });
    writeFileSync(join(factoryStateDir(dir), 'chain-sess-b.json'), '{broken', 'utf8');
    expect(readChainLedger(dir, 'sess-b')).toBeNull();
    expect(readChainLedger(dir, '../evil')).toBeNull();
  });

  it('returns null when the project routes file is missing or malformed', () => {
    const dir = tempDir();
    expect(readProjectRoutes(dir)).toBeNull();
    writeProjectRoutes(dir, { 'success:*': { stage: 'x', skill: 'x' } });
    expect(readProjectRoutes(dir)).toEqual({ 'success:*': { stage: 'x', skill: 'x' } });
    writeProjectRoutes(dir, 'not-an-object' as unknown as Record<string, unknown>);
    expect(readProjectRoutes(dir)).toBeNull();
  });

  it('remaps the legacy full-template success:launch diagnose skill to debug (#4676)', () => {
    const dir = tempDir();
    const legacy = {
      'success:intake': { stage: 'intent', skill: 'intent' },
      'success:intent': { stage: 'launch', skill: 'launch' },
      'success:launch': { stage: 'diagnose', skill: 'diagnose' },
    };
    writeProjectRoutes(dir, legacy);
    expect(readProjectRoutes(dir)).toEqual({ ...legacy, 'success:launch': { stage: 'diagnose', skill: 'debug' } });
    // The file on disk is never rewritten.
    expect(JSON.parse(readFileSync(join(dir, '.omc', 'factory-routes.json'), 'utf8'))).toEqual(legacy);
  });

  it('leaves custom diagnose routes alone', () => {
    const dir = tempDir();
    const custom = {
      'success:launch': { stage: 'diagnose', skill: 'diagnose', verify: ['npm test'] },
      'failed:*': { stage: 'diagnose', skill: 'diagnose' },
    };
    writeProjectRoutes(dir, custom);
    expect(readProjectRoutes(dir)).toEqual(custom);

    const ownSkill = tempDir();
    mkdirSync(join(ownSkill, '.claude', 'skills', 'diagnose'), { recursive: true });
    writeFileSync(join(ownSkill, '.claude', 'skills', 'diagnose', 'SKILL.md'), '# diagnose\n', 'utf8');
    writeProjectRoutes(ownSkill, { 'success:launch': { stage: 'diagnose', skill: 'diagnose' } });
    expect(readProjectRoutes(ownSkill)).toEqual({ 'success:launch': { stage: 'diagnose', skill: 'diagnose' } });
  });
});

describe('planChainEnqueue', () => {
  it('returns null and records nothing when the session has no ledger', () => {
    const dir = tempDir();
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir)).toEqual([]);
  });

  it('enqueues the chain on a clean exit using the project route table', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    const chain = planChainEnqueue(dir, 'sess-a', 'prompt_input_exit');
    expect(chain).toMatchObject({
      outcome: 'success',
      reason: 'prompt_input_exit',
      sessionId: 'sess-a',
      intentId: 'intent-a',
      includeUserSettings: false,
      routeTable: { 'success:*': { stage: 'spec', skill: 'spec' } },
    });
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'enqueued', stage: 'spec', intentId: 'intent-a' });
  });

  it('uses the originating ledger choice instead of the recovering process environment', () => {
    const routeTable = { 'success:*': { stage: 'spec', skill: 'spec' } };
    const optedIn = tempDir();
    writeLedger(optedIn, 'sess-opted-in', { intentId: 'intent-opted-in', includeUserSettings: true });
    writeProjectRoutes(optedIn, routeTable);
    vi.stubEnv(AFK_INCLUDE_USER_SETTINGS_ENV, '0');
    expect(planChainEnqueue(optedIn, 'sess-opted-in', 'prompt_input_exit')).toMatchObject({ includeUserSettings: true });

    const optedOut = tempDir();
    writeLedger(optedOut, 'sess-opted-out', { intentId: 'intent-opted-out', includeUserSettings: false });
    writeProjectRoutes(optedOut, routeTable);
    vi.stubEnv(AFK_INCLUDE_USER_SETTINGS_ENV, '1');
    expect(planChainEnqueue(optedOut, 'sess-opted-out', 'prompt_input_exit')).toMatchObject({ includeUserSettings: false });

    const legacy = tempDir();
    writeLedger(legacy, 'sess-legacy', { intentId: 'intent-legacy' });
    writeProjectRoutes(legacy, routeTable);
    expect(planChainEnqueue(legacy, 'sess-legacy', 'prompt_input_exit')).toMatchObject({ includeUserSettings: false });
  });

  it('the project file overrides a ledger copy', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', routeTable: { 'success:*': { stage: 'ledger', skill: 'ledger' } } });
    writeProjectRoutes(dir, { 'success:*': { stage: 'project', skill: 'project' } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')?.routeTable).toEqual({ 'success:*': { stage: 'project', skill: 'project' } });
  });

  it('falls back to a well-formed ledger copy when there is no project file', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', routeTable: { 'success:*': { stage: 'ledger', skill: 'ledger' } } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')?.routeTable).toEqual({ 'success:*': { stage: 'ledger', skill: 'ledger' } });
  });

  it('a nested ledger copy does not shadow the project file', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', routeTable: { success: { stage: 'ledger', skill: 'ledger' } } });
    writeProjectRoutes(dir, { 'success:*': { stage: 'project', skill: 'project' } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')?.routeTable).toEqual({ 'success:*': { stage: 'project', skill: 'project' } });
  });

  it('a nested ledger copy with no project file halts loudly, not silently', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', routeTable: { success: { stage: 'ledger', skill: 'ledger' } } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-2)).toMatchObject({ decision: 'malformed-route-table', source: 'ledger' });
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'no-route' });
  });

  it('a nested project file is rejected the same way', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    writeProjectRoutes(dir, { success: { stage: 'project', skill: 'project' } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'no-route' });
  });

  it('a stale ledger copy cannot route a stage the project file retired', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', routeTable: { 'success:*': { stage: 'ledger', skill: 'ledger' } } });
    writeProjectRoutes(dir, {});
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'no-route' });
  });

  it('a headless completion (reason other) routes as success and enqueues the chain', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    const chain = planChainEnqueue(dir, 'sess-a', 'other');
    expect(chain).toMatchObject({ outcome: 'success', reason: 'other', sessionId: 'sess-a', intentId: 'intent-a' });
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'enqueued', stage: 'spec' });
  });

  it('a failed exit with no route halts the chain and leaves a stop marker', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    expect(planChainEnqueue(dir, 'sess-a', 'clear')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'no-route', outcome: 'failed' });
    expect(readChainStopMarker('intent-a', factoryStateDir(dir))).toMatchObject({ intentId: 'intent-a', reason: 'session-end:clear' });
  });

  it('a clean exit with no route simply ends the chain without a stop marker', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'no-route', outcome: 'success' });
    expect(readChainStopMarker('intent-a', factoryStateDir(dir))).toBeNull();
  });

  it('a human gate halts the chain and leaves a stop marker', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', {
      intentId: 'intent-a',
      routeTable: { 'success:*': { stage: 'spec', skill: 'spec' } },
      gate: 'intent-accept',
    });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'human-gate', gate: 'intent-accept' });
    expect(readChainStopMarker('intent-a', factoryStateDir(dir))).toMatchObject({ reason: 'human-gate:intent-accept' });
  });

  it('an auto-pass gate with check evidence enqueues and records the signer fact', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', {
      intentId: 'intent-a',
      routeTable: { 'success:*': { stage: 'spec', skill: 'spec' } },
      gate: 'spec-approve',
      gateFacts: { irreversibleOrExternal: false, precedentSetting: false, valueJudgment: false, mechanicalChecksPassed: true },
    });
    writeCheckEvidence(dir, 'sess-a');
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).not.toBeNull();
    expect(readDecisions(dir)).toEqual(expect.arrayContaining([
      expect.objectContaining({ decision: 'auto-pass', gate: 'spec-approve' }),
      expect.objectContaining({ decision: 'enqueued' }),
    ]));
  });

  it('missing gate facts fail conservative to a human gate', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', {
      intentId: 'intent-a',
      routeTable: { 'success:*': { stage: 'spec', skill: 'spec' } },
      gate: 'spec-approve',
    });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'human-gate' });
  });

  it('a guardrail rejection skips the enqueue and records it', () => {
    const dir = tempDir();
    for (let i = 0; i < DAILY_CHAIN_LIMIT; i++) {
      const permit = acquireChainSlot('intent-cap', factoryStateDir(dir));
      if (permit.allowed) releaseChainSlot(permit as ChainSlotPermit);
    }
    writeLedger(dir, 'sess-a', { intentId: 'intent-cap' });
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'guardrail', guardrail: 'daily-cap' });
  });

  it('an invalid ledger (bad tracker repo) halts without enqueueing', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', {
      intentId: 'intent-a',
      routeTable: { 'success:*': { stage: 'spec', skill: 'spec' } },
      tracker: { repo: 'bad repo; rm', issue: 1, nextLabel: 'x', failedLabel: 'y' },
    });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'invalid-ledger' });
  });

  it('rejects a ledger whose intentId carries path metacharacters', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: '../../evil' });
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    expect(planChainEnqueue(dir, 'sess-a', 'other')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'invalid-ledger' });
    // No stop marker may escape the factory dir (or be written at all).
    expect(existsSync(join(factoryStateDir(dir), 'chain-....stopped.json'))).toBe(false);
    expect(existsSync(join(dir, 'evil.stopped.json'))).toBe(false);
  });

  it('rejects a ledger route whose stage or skill carries path metacharacters', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', routeTable: { 'success:*': { stage: '../evil', skill: 'spec' } } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'invalid-ledger' });

    const failedDir = tempDir();
    writeLedger(failedDir, 'sess-a', { intentId: 'intent-a', routeTable: { 'failed:clear': { stage: 'spec', skill: 'x".y' } } });
    expect(planChainEnqueue(failedDir, 'sess-a', 'clear')).toBeNull();
    expect(readDecisions(failedDir).at(-1)).toMatchObject({ decision: 'invalid-ledger' });
    // failed outcome leaves a halt marker inside the factory dir only.
    expect(readChainStopMarker('intent-a', factoryStateDir(failedDir))).toMatchObject({ reason: 'invalid-ledger:clear' });
  });

  it('a terminal route (skill stop) halts the chain without enqueueing', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', routeTable: { 'success:*': { stage: 'harbor', skill: 'stop' } } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'chain-terminal', stage: 'harbor' });
    expect(readChainStopMarker('intent-a', factoryStateDir(dir))).toMatchObject({ reason: 'terminal:harbor' });
  });

  it('halts with chain-loop-capped when the next stage hit its visit cap', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', {
      intentId: 'intent-a',
      routeTable: { 'failed:clear': { stage: 'spec', skill: 'spec' } },
      visits: { spec: 2 },
    });
    expect(planChainEnqueue(dir, 'sess-a', 'clear')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'chain-loop-capped', stage: 'spec', visits: 2, cap: 2 });
    expect(readChainStopMarker('intent-a', factoryStateDir(dir))).toMatchObject({ reason: 'loop-capped:spec' });
  });

  it('enqueues while visits are under the cap and carries them forward', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', {
      intentId: 'intent-a',
      routeTable: { 'failed:clear': { stage: 'spec', skill: 'spec' } },
      visits: { spec: 1 },
      maxStageVisits: 3,
    });
    const chain = planChainEnqueue(dir, 'sess-a', 'clear');
    expect(chain).not.toBeNull();
    expect(chain?.visits).toEqual({ spec: 1 });
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'enqueued', stage: 'spec' });
  });

  it('an invalid maxStageVisits falls back to the default cap', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', {
      intentId: 'intent-a',
      routeTable: { 'failed:clear': { stage: 'spec', skill: 'spec' } },
      visits: { spec: 2 },
      maxStageVisits: 0,
    });
    expect(planChainEnqueue(dir, 'sess-a', 'clear')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'chain-loop-capped', cap: 2 });
  });

  it('a non-boolean mechanicalChecksPassed does not auto-pass a gate without check evidence', () => {
    for (const [sessionId, mechanicalChecksPassed] of [['sess-string', 'true'], ['sess-number', 1]] as const) {
      const dir = tempDir();
      writeLedger(dir, sessionId, {
        intentId: 'intent-a',
        routeTable: { 'success:*': { stage: 'spec', skill: 'spec' } },
        gate: 'spec-approve',
        gateFacts: { irreversibleOrExternal: false, precedentSetting: false, valueJudgment: false, mechanicalChecksPassed },
      });
      expect(planChainEnqueue(dir, sessionId, 'prompt_input_exit')).toBeNull();
      expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'human-gate', gate: 'spec-approve' });
    }
  });

  it('a null ledger routeTable is treated as absent and the project file routes the chain', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', routeTable: null });
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toMatchObject({
      intentId: 'intent-a',
      routeTable: { 'success:*': { stage: 'spec', skill: 'spec' } },
    });
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'enqueued', stage: 'spec' });
  });

  it('an invalid ledger does not consume a daily chain slot', () => {
    const dir = tempDir();
    writeLedger(dir, 'sess-a', {
      intentId: 'intent-a',
      tracker: { repo: 'bad repo with spaces', issue: 1, nextLabel: 'next', failedLabel: 'fail' },
    });
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'invalid-ledger' });

    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    for (let i = 0; i < DAILY_CHAIN_LIMIT; i++) {
      expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).not.toBeNull();
    }
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'guardrail', guardrail: 'daily-cap' });
  });

  it('a session that ends again after its chain halted does not start the next link', () => {
    const dir = tempDir();
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    // 'clear' has no route, so the first end halts the chain.
    expect(planChainEnqueue(dir, 'sess-a', 'clear')).toBeNull();
    // The session is resumed and ends cleanly: the halted chain must stay stopped.
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'chain-halted', intentId: 'intent-a', haltReason: 'session-end:clear' });
  });

  it('a sibling link of a halted chain does not start the next link', () => {
    const dir = tempDir();
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    writeLedger(dir, 'sess-sibling', { intentId: 'intent-a' });
    writeLedger(dir, 'sess-a', { intentId: 'intent-a', gate: 'intent-accept' });
    expect(planChainEnqueue(dir, 'sess-a', 'prompt_input_exit')).toBeNull();
    expect(planChainEnqueue(dir, 'sess-sibling', 'prompt_input_exit')).toBeNull();
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'chain-halted', sessionId: 'sess-sibling', haltReason: 'human-gate:intent-accept' });
  });

  it('a new run of a halted intent is not blocked by the old stop marker', () => {
    const dir = tempDir();
    writeProjectRoutes(dir, { 'success:*': { stage: 'spec', skill: 'spec' } });
    writeLedger(dir, 'sess-a', { intentId: 'intent-a' });
    expect(planChainEnqueue(dir, 'sess-a', 'clear')).toBeNull();
    expect(readChainStopMarker('intent-a', factoryStateDir(dir))).not.toBeNull();
    // A deliberate new run writes its ledger after the halt.
    writeLedger(dir, 'sess-new', { intentId: 'intent-a' });
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(factoryStateDir(dir), 'chain-sess-new.json'), later, later);
    expect(planChainEnqueue(dir, 'sess-new', 'prompt_input_exit')).toMatchObject({ intentId: 'intent-a', sessionId: 'sess-new', outcome: 'success' });
    expect(readDecisions(dir).at(-1)).toMatchObject({ decision: 'enqueued', stage: 'spec' });
  });
});
