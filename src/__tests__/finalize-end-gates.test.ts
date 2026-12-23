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
import { recordReview, repoState, runCheck } from '../../scripts/lib/finalize-receipts.mjs';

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

  it('does not count a negated or deferred English claim in the finalize gate', () => {
    expect(claimsCompletion('The parser is not done yet.', { finalize: true })).toBe(false);
    expect(claimsCompletion('It is not fixed.', { finalize: true })).toBe(false);
    expect(claimsCompletion("It wasn't really fixed.", { finalize: true })).toBe(false);
    expect(claimsCompletion('Fixed in the follow-up.', { finalize: true })).toBe(false);
  });

  it('counts the claims the finalize exclusions used to drop', () => {
    for (const message of [
      'Fixed in next.config.js.',
      'Fixed in the next commit (abc1234).',
      'I have not only fixed the bug but also added tests.',
      "The tests that weren't passing are fixed.",
    ]) {
      expect(claimsCompletion(message, { finalize: true })).toBe(true);
    }
  });

  it('keeps the drift guard behaviour as on dev: negated and deferred words are still claims', () => {
    expect(claimsCompletion('It is not fixed.')).toBe(true);
    expect(claimsCompletion('Fixed in the follow-up.')).toBe(true);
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

  it('a stop_hook_active re-entry never blocks, even when the missing set changed', async () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's5');
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's5', data: CLAIM, reentry: false }).decision).toBe('block');
    await runCheck({ name: 'unit', run: 'false', lane: 'unit' }, { cwd: repo, omcRoot });
    const changed = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's5', data: CLAIM, reentry: true });
    expect(changed.decision).toBeUndefined();
    expect(changed.systemMessage).toBeTruthy();
  });

  it('a malformed project config blocks within the block limit and says that the file cannot be read', () => {
    const { repo, omcRoot } = makeProject();
    writeFileSync(join(repo, '.claude', 'omc.jsonc'), '{ "finalize": ');
    requireFinalize(omcRoot, 's9');
    const out = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's9', data: CLAIM, reentry: false });
    expect(out).toMatchObject({ decision: 'block' });
    expect(out.reason).toContain('cannot be read');
    expect(out.reason).not.toContain('no finalize commands are configured');
    out.count();
    expect(JSON.parse(readFileSync(join(omcRoot, 'state', 'sessions', 's9', 'finalize-gate.json'), 'utf8')).blocks).toBe(1);
    for (let i = 0; i < 2; i++) {
      const again = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's9', data: CLAIM, reentry: false });
      expect(again).toMatchObject({ decision: 'block' });
      again.count();
    }
    const released = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's9', data: CLAIM, reentry: false });
    expect(released).toMatchObject({ continue: true, suppressOutput: true });
    expect(released.systemMessage).toContain('3 blocks for this commit');
  });

  it('a session in a subdirectory is checked against the section at the repository top-level', () => {
    const { repo, omcRoot } = makeProject();
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    requireFinalize(omcRoot, 's13');
    const out = evaluateEndGates({ directory: sub, omcRoot, sessionId: 's13', data: CLAIM, reentry: false });
    expect(out).toMatchObject({ decision: 'block' });
    expect(out.reason).toContain('unit');
  });

  it('an ultragoal stop in a session without a session directory blocks; the block is counted only when the caller counts it', () => {
    const { repo, omcRoot } = makeProject();
    const gateFile = join(omcRoot, 'state', 'sessions', 'ultragoal-only', 'finalize-gate.json');
    const out = evaluateEndGates({ directory: repo, omcRoot, sessionId: 'ultragoal-only', data: CLAIM, reentry: false, ultragoalActive: true });
    expect(out).toMatchObject({ decision: 'block' });
    expect(existsSync(gateFile)).toBe(false);
    out.count();
    expect(existsSync(gateFile)).toBe(true);
  });

  it('a question alone does not block, and a claim before a question still blocks', () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's10');
    const question = { last_assistant_message: 'Should I continue with the lexer?' };
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's10', data: question, reentry: false })).toBeNull();
    for (const text of ['Is the parser implemented?', 'What still needs to be done?', 'Which bug should be fixed first?', 'Want me to push once it is fixed?', 'I have read the code. What still needs to be done?', "What's left to be done?", 'What’s left to be done?', 'OK, which bug should be fixed first?', 'Which tasks are completed?', 'How many tests are fixed?', 'Which one is done?', 'Who marked it done?', "What if it's already fixed?", 'How should we mark it done, is there a flag?']) {
      expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's10', data: { last_assistant_message: text }, reentry: false }), text).toBeNull();
    }
    const doneWantPush = { last_assistant_message: 'Done, want me to push?' };
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's10', data: doneWantPush, reentry: false })).toMatchObject({ decision: 'block' });
    const whenDone = { last_assistant_message: 'When all tests passed I marked it done, shall I push?' };
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's10', data: whenDone, reentry: false })).toMatchObject({ decision: 'block' });
    const whenWant = { last_assistant_message: 'When I finished the refactor I marked it done, want me to push?' };
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's10', data: whenWant, reentry: false })).toMatchObject({ decision: 'block' });
    const claim = { last_assistant_message: 'The parser is implemented. Should I continue with the lexer?' };
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's10', data: claim, reentry: false })).toMatchObject({ decision: 'block' });
  });

  it('a negated claim does not block', () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's11');
    const data = { last_assistant_message: 'The parser is not done yet.' };
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's11', data, reentry: false })).toBeNull();
  });

  it('only the last 2000 characters of a long message are read for a claim', () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's12');
    const data = { last_assistant_message: `all done. ${'still working on the lexer. '.repeat(200)}` };
    expect(evaluateEndGates({ directory: repo, omcRoot, sessionId: 's12', data, reentry: false })).toBeNull();
  });

  it('three blocks for one HEAD, then release; a new HEAD starts the count again', () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's6');
    for (let i = 0; i < 3; i++) {
      const out = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's6', data: CLAIM, reentry: false });
      expect(out.decision).toBe('block');
      out.count();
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

  it('an owner-confirmation review releases the stop with its reason, so the owner sees the decision', async () => {
    const { repo, omcRoot } = makeProject();
    requireFinalize(omcRoot, 's13');
    await runCheck({ name: 'unit', run: 'true', lane: 'unit' }, { cwd: repo, omcRoot });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    recordReview(repoState(repo, omcRoot).dir, { head, verdict: 'OWNER_CONFIRMATION_REQUIRED', evidence: 'policy call', source: 'test' });
    const result = evaluateEndGates({ directory: repo, omcRoot, sessionId: 's13', data: CLAIM, reentry: false });
    expect(result.decision).toBeUndefined();
    expect(result.systemMessage).toMatch(/the review asks for an owner decision/);
    expect(result.systemMessage).toMatch(/until the owner decides/);
  });
});

describe('omc finalize require', () => {
  it('with --json prints the armed session as one JSON line', () => {
    const { repo } = makeProject();
    const lines: string[] = [];
    expect(finalizeRequire({ cwd: repo, session: 's14', json: true, out: (line: string) => lines.push(line) })).toBe(0);
    expect(lines).toEqual([JSON.stringify({ session: 's14', armed: true })]);
  });

  it('writes the session marker and needs a session id', () => {
    const { repo, omcRoot } = makeProject();
    const lines: string[] = [];
    expect(finalizeRequire({ cwd: repo, session: 's8', out: (line: string) => lines.push(line) })).toBe(0);
    expect(lines).toEqual(['Finalize gate armed for session s8.']);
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
