import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeRequire } from '../cli/commands/finalize.js';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { evaluateEndGates, requireFinalize } from '../../scripts/lib/end-gates.mjs';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { claimsCompletion } from '../../scripts/lib/completion-claim.mjs';
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { runCheck } from '../../scripts/lib/finalize-receipts.mjs';

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

let TMP = '';
const ORIGINAL_FINALIZE = process.env.OMC_FINALIZE;

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-end-gates-'));
});

afterAll(() => {
  if (ORIGINAL_FINALIZE === undefined) delete process.env.OMC_FINALIZE;
  else process.env.OMC_FINALIZE = ORIGINAL_FINALIZE;
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.OMC_FINALIZE = '1';
});

let counter = 0;

// A repository with a committed finalize section (one command, unit) and no receipts yet.
function makeProject(withSection = true): { repo: string; omcRoot: string } {
  counter += 1;
  const repo = join(TMP, `project-${counter}`);
  mkdirSync(join(repo, '.claude'), { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, env: { ...process.env, ...GIT_ENV } });
  git(['init', '-q', '-b', 'main']);
  const config = withSection ? { finalize: { commands: [{ name: 'unit', run: 'true', lane: 'unit' }] } } : { model: 'x' };
  writeFileSync(join(repo, '.claude', 'omc.jsonc'), JSON.stringify(config));
  git(['add', '.claude/omc.jsonc']);
  git(['commit', '-q', '-m', 'config']);
  return { repo, omcRoot: join(repo, '.omc') };
}

function commitFile(repo: string, file: string): void {
  writeFileSync(join(repo, file), `${file}\n`);
  execFileSync('git', ['add', file], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', file], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
}

const CLAIM = { last_assistant_message: 'all done' };

describe('completion claim', () => {
  it('recognises a completion claim and ignores plain progress', () => {
    expect(claimsCompletion('all done')).toBe(true);
    expect(claimsCompletion('still working on the parser')).toBe(false);
  });
});

describe('finalize end gate', () => {
  it('blocks a completion claim without receipts and names the missing command', () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's1');
    const out = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's1', data: CLAIM, reentry: false });
    expect(out).toMatchObject({ decision: 'block' });
    expect(out.reason).toContain('unit');
    expect(Buffer.byteLength(out.reason, 'utf8')).toBeLessThanOrEqual(600);
  });

  it('does nothing without the switch, without the marker, without a claim, or in a session with no marker', () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's2');
    process.env.OMC_FINALIZE = '0';
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's2', data: CLAIM, reentry: false })).toBeNull();
    process.env.OMC_FINALIZE = '1';
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's2', data: { last_assistant_message: 'working' }, reentry: false })).toBeNull();
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 'no-marker', data: CLAIM, reentry: false })).toBeNull();
  });

  it('a project without a finalize section is not blocked; the hook prints the init hint', () => {
    const { repo, omcRoot } = makeProject(false);
    requireFinalize(omcRoot, 's3');
    const out = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's3', data: CLAIM, reentry: false });
    expect(out).toMatchObject({ continue: true, suppressOutput: true });
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain('omc finalize init');
  });

  it('a stop_hook_active re-entry with the same missing set releases with a system message', () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's4');
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's4', data: CLAIM, reentry: false }).decision).toBe('block');
    const again = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's4', data: CLAIM, reentry: true });
    expect(again.decision).toBeUndefined();
    expect(again.systemMessage).toBeTruthy();
  });

  it('a stop_hook_active re-entry with a changed missing set blocks again', async () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's5');
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's5', data: CLAIM, reentry: false }).decision).toBe('block');
    await runCheck({ name: 'unit', run: 'false', lane: 'unit' }, { cwd: repo, omcRoot });
    const changed = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's5', data: CLAIM, reentry: true });
    expect(changed.decision).toBe('block');
    expect(changed.reason).toContain('unit failed');
  });

  it('three blocks for one HEAD, then release; a new HEAD starts the count again', () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's6');
    for (let i = 0; i < 3; i++) {
      expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's6', data: CLAIM, reentry: false }).decision).toBe('block');
    }
    const released = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's6', data: CLAIM, reentry: false });
    expect(released.decision).toBeUndefined();
    expect(released.systemMessage).toBeTruthy();
    commitFile(repo, 'next.txt');
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's6', data: CLAIM, reentry: false }).decision).toBe('block');
  });

  it('passes once receipts are valid for HEAD', async () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's7');
    await runCheck({ name: 'unit', run: 'true', lane: 'unit' }, { cwd: repo, omcRoot });
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's7', data: CLAIM, reentry: false })).toBeNull();
  });
});

describe('omc finalize require', () => {
  it('writes the session marker and needs a session id', () => {
    const { repo, omcRoot } = makeProject();
    const lines: string[] = [];
    expect(finalizeRequire({ cwd: repo, session: 's8', out: (line: string) => lines.push(line) })).toBe(0);
    const marker = join(omcRoot, 'state', 'sessions', 's8', 'finalize-required.json');
    expect(existsSync(marker)).toBe(true);
    expect(JSON.parse(readFileSync(marker, 'utf8')).session_id).toBe('s8');
    const saved = process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    try {
      expect(finalizeRequire({ cwd: repo, out: () => undefined })).toBe(1);
    } finally {
      if (saved !== undefined) process.env.CLAUDE_CODE_SESSION_ID = saved;
    }
  });
});
