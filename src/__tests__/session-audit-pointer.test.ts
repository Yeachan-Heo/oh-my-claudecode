// The /clear pointer to the last premise audit (D2-14, sub-step 7): a start with source `clear` shows the verdict once.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const SESSION_START = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));

let tempDir: string;
let home: string;
let project: string;
let stateDir: string;
let auditsRoot: string;

function latestPath(): string {
  return join(auditsRoot, 'latest.json');
}

function writeLatest(consumed: boolean): void {
  mkdirSync(auditsRoot, { recursive: true });
  writeFileSync(latestPath(), JSON.stringify({
    sessionId: 'sess-audited',
    verdictPath: join(auditsRoot, 'sess-audited', 'verdict.md'),
    verdict: 'ITERATE',
    consumed,
  }));
}

function startSession(source: string | undefined): string {
  const payload: Record<string, unknown> = { hook_event_name: 'SessionStart', session_id: 'sess-next', cwd: project };
  if (source) payload.source = source;
  const stdout = execFileSync(process.execPath, [SESSION_START], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      OMC_STATE_DIR: stateDir,
      OMC_NOTIFY: '0',
      OMC_HOOK_BACKGROUND_CHILD: '1',
    },
    timeout: 20000,
  });
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'audit-pointer-'));
  home = join(tempDir, 'home');
  project = join(tempDir, 'project');
  stateDir = join(tempDir, 'state');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  // The state root the hook resolves for this project (same environment, same resolver).
  const saved = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = stateDir;
  try {
    auditsRoot = join(await resolveOmcStateRoot(project), 'audits');
  } finally {
    if (saved === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = saved;
  }
});

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('session audit pointer after /clear', () => {
  it('shows [SESSION AUDIT] with the verdict path once after a clear start and marks it consumed', () => {
    writeLatest(false);
    const context = startSession('clear');
    expect(context).toContain('[SESSION AUDIT]');
    expect(context).toContain(join(auditsRoot, 'sess-audited', 'verdict.md'));
    expect(JSON.parse(readFileSync(latestPath(), 'utf8')).consumed).toBe(true);
  });

  it('does not show the pointer again on a second clear start', () => {
    const context = startSession('clear');
    expect(context).not.toContain('[SESSION AUDIT]');
  });

  it('does not show the pointer on a startup start and leaves consumed unchanged', () => {
    writeLatest(false);
    const context = startSession('startup');
    expect(context).not.toContain('[SESSION AUDIT]');
    expect(JSON.parse(readFileSync(latestPath(), 'utf8')).consumed).toBe(false);
  });

});
