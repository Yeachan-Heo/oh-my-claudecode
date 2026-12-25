import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearInjectedRules, createRulesInjectorHook } from '../../hooks/rules-injector/index.js';

const SESSION_START = fileURLToPath(new URL('../../../scripts/session-start.mjs', import.meta.url));

const CURSOR_BODY = 'CURSOR RULE BODY FOR S5966-N2';

let project: string;
let sessionId: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'omc-compact-rules-'));
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(join(project, '.cursor', 'rules'), { recursive: true });
  writeFileSync(join(project, '.cursor', 'rules', 'c.mdc'), `---\nglobs: src/**\n---\n${CURSOR_BODY}`);
  writeFileSync(join(project, 'src', 'b.ts'), 'export {};');
  sessionId = `s5966-n2-${Date.now()}-${Math.random().toString(36).slice(2)}`;
});

afterEach(() => {
  clearInjectedRules(sessionId);
  rmSync(project, { recursive: true, force: true });
});

function injectForWrite(): string {
  return createRulesInjectorHook(project).processToolExecution('write', join(project, 'src', 'b.ts'), sessionId);
}

/** Runs the real SessionStart hook for a compaction of this session, the way Claude Code does. */
function startAfterCompaction(): void {
  const result = spawnSync(process.execPath, [SESSION_START], {
    cwd: project,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: sessionId, cwd: project, source: 'compact' }),
    encoding: 'utf-8',
    timeout: 20_000,
  });
  expect(result.status).toBe(0);
}

describe('[D194-N2] rules injected before a compaction are injected again after it', () => {
  it('re-injects a Cursor rule once the compaction has cleared the InstructionsLoaded journal', () => {
    expect(injectForWrite()).toContain(CURSOR_BODY);

    startAfterCompaction();

    expect(injectForWrite()).toContain(CURSOR_BODY);
  });
});
