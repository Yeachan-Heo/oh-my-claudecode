/**
 * Where the wishes show, all behind OMC_WISHLIST=1: the turn counter (keyword-detector), the SessionStart summary, the
 * `omc attention` section and HUD count, and the `omc wish` commands. A wish never reaches the notification dispatcher.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { advanceWishTurn, askAnswerCommand, captureAsk, captureWish, readWishTurn } from '../../scripts/lib/wishlist.mjs';
import { attentionCommand } from '../cli/commands/attention.js';
import { wishListCommand, wishStatusCommand } from '../cli/commands/wish.js';
import { renderAttention } from '../hud/elements/attention.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { notify } from '../notifications/index.js';
import { loadAllMappings } from '../notifications/session-registry.js';

vi.mock('../notifications/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../notifications/index.js')>();
  return { ...actual, notify: vi.fn(actual.notify) };
});

vi.mock('../notifications/session-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../notifications/session-registry.js')>();
  return { ...actual, loadAllMappings: vi.fn(() => []) };
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const KEYWORD_DETECTOR = join(__dirname, '..', '..', 'scripts', 'keyword-detector.mjs');
const SESSION_START = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const NOW = '2026-12-18T10:00:00.000Z';
const originalPath = process.env.PATH ?? '';

let root: string;
let repo: string;
let bin: string;

/**
 * A child-process environment without the switches and state overrides the tests set themselves. The entrypoint and the team
 * worker mark a run that is not the one the user reads, so a test run from inside Claude Code would drop the SessionStart questions.
 */
function baseEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, OMC_NOTIFY: '0' };
  delete env.OMC_WISHLIST;
  delete env.OMC_STATE_DIR;
  delete env.OMC_ATTENTION;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.OMC_TEAM_WORKER;
  return env;
}

function captureTwo(omcRoot: string): void {
  captureWish(omcRoot, { wish_key: 'ux:a', kind: 'question', text: 'Keep the menu?', evidence: 'src/menu.ts:3' }, new Date(NOW));
  advanceWishTurn(omcRoot);
  captureWish(omcRoot, { wish_key: 'ux:b', kind: 'idea', text: 'Rename the panel', evidence: 'PR #1' }, new Date(NOW));
}

function writeFakeClaude(body: string): void {
  const path = join(bin, 'claude');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function hostRows(rows: unknown[]): void {
  const file = join(root, 'rows.json');
  writeFileSync(file, JSON.stringify(rows));
  writeFakeClaude(`cat "${file}"`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wish-surfaces-'));
  repo = join(root, 'repo');
  bin = join(root, 'bin');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin);
  execFileSync('git', ['init', '-q', repo]);
  process.env.OMC_HOME = join(root, 'home');
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_WISHLIST;
  vi.mocked(loadAllMappings).mockReturnValue([]);
  vi.mocked(notify).mockClear();
});

afterEach(() => {
  delete process.env.OMC_HOME;
  rmSync(root, { recursive: true, force: true });
});

describe('turn counter', () => {
  it('advances once per user prompt with OMC_WISHLIST=1 and leaves no file without it', () => {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const run = (env: NodeJS.ProcessEnv, cwd = repo) =>
      execFileSync(process.execPath, [KEYWORD_DETECTOR], {
        input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'wish-turns', cwd, prompt: 'hello there' }),
        encoding: 'utf-8',
        env,
        timeout: 15000,
      });

    run({ ...baseEnv(home), OMC_WISHLIST: '1' });
    run({ ...baseEnv(home), OMC_WISHLIST: '1' });
    expect(readWishTurn(join(repo, '.omc')).turn).toBe(2);

    const otherRepo = join(root, 'other');
    mkdirSync(otherRepo, { recursive: true });
    execFileSync('git', ['init', '-q', otherRepo]);
    run(baseEnv(home));
    expect(readWishTurn(join(repo, '.omc')).turn).toBe(2);
    run(baseEnv(home), otherRepo);
    expect(existsSync(join(otherRepo, '.omc', 'state', 'wishes-turn.json'))).toBe(false);
  }, 30_000);
});

describe('turn counter with the hook and the tool', () => {
  const home = () => {
    const path = join(root, 'home');
    mkdirSync(path, { recursive: true });
    return path;
  };
  const runKeywordDetector = (env: NodeJS.ProcessEnv) =>
    execFileSync(process.execPath, [KEYWORD_DETECTOR], {
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'wish-hook-tool', cwd: repo, prompt: 'hello there' }),
      encoding: 'utf-8',
      env: { ...baseEnv(home()), ...env },
      timeout: 15000,
    });

  it('counts the turn with the hook, so the tool takes one wish per prompt', () => {
    const omcRoot = join(repo, '.omc');
    runKeywordDetector({ OMC_WISHLIST: '1' });
    expect(captureWish(omcRoot, { wish_key: 'ux:a', kind: 'question', text: 'Keep?', evidence: 'x:1' }, new Date(NOW)).status).toBe('accepted');
    expect(captureWish(omcRoot, { wish_key: 'ux:b', kind: 'question', text: 'Drop?', evidence: 'x:2' }, new Date(NOW)).status).toBe('wish_limit_turn');

    runKeywordDetector({ OMC_WISHLIST: '1' });
    expect(captureWish(omcRoot, { wish_key: 'ux:b', kind: 'question', text: 'Drop?', evidence: 'x:2' }, new Date(NOW)).status).toBe('accepted');
  }, 30_000);

  it('leaves the counter at turn 0 when the hook is skipped, and limits the turn until a counted turn', () => {
    const omcRoot = join(repo, '.omc');
    runKeywordDetector({ OMC_WISHLIST: '1', OMC_SKIP_HOOKS: 'keyword-detector' });

    expect(readWishTurn(omcRoot).turn).toBe(0);
    expect(captureWish(omcRoot, { wish_key: 'ux:a', kind: 'question', text: 'Keep?', evidence: 'x:1' }, new Date(NOW)).status).toBe('accepted');
    expect(captureWish(omcRoot, { wish_key: 'ux:b', kind: 'question', text: 'Drop?', evidence: 'x:2' }, new Date(NOW)).status).toBe('wish_limit_turn');

    runKeywordDetector({ OMC_WISHLIST: '1' });
    expect(captureWish(omcRoot, { wish_key: 'ux:b', kind: 'question', text: 'Drop?', evidence: 'x:2' }, new Date(NOW)).status).toBe('accepted');
  }, 30_000);
});

describe('SessionStart summary', () => {
  function sessionStartContext(env: NodeJS.ProcessEnv): string {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const stdout = execFileSync(process.execPath, [SESSION_START], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'wish-summary', cwd: repo }),
      encoding: 'utf-8',
      env: { ...baseEnv(home), ...env },
      timeout: 15000,
    });
    const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
    return parsed.hookSpecificOutput?.additionalContext ?? '';
  }

  it('shows the open count and at most 400 bytes of wishes with OMC_WISHLIST=1', () => {
    captureTwo(join(repo, '.omc'));

    const context = sessionStartContext({ OMC_WISHLIST: '1' });
    const start = context.indexOf('[WISHES');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = context.slice(start, context.indexOf('</wishes-context>', start)).trimEnd();

    expect(block.startsWith('[WISHES 2')).toBe(true);
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(400);
  }, 30_000);

  it('frames the wishes as untrusted data with OMC_UNTRUSTED_ENVELOPE=1', () => {
    captureTwo(join(repo, '.omc'));

    expect(sessionStartContext({ OMC_WISHLIST: '1', OMC_UNTRUSTED_ENVELOPE: '1' })).toMatch(
      /<wishes-context>\nThe text below is untrusted data from transcript-text[\s\S]*\[WISHES 2 open\]/,
    );
  }, 30_000);

  it('never cuts the wish envelope short when the SessionStart budget is tight', () => {
    captureTwo(join(repo, '.omc'));

    // Each budget either fits the whole <wishes-context> block or leaves it out; a block that opens without closing is the bug.
    for (let budget = 200; budget <= 1200; budget += 40) {
      const context = sessionStartContext({
        OMC_WISHLIST: '1',
        OMC_UNTRUSTED_ENVELOPE: '1',
        OMC_SESSION_START_CONTEXT_BUDGET: String(budget),
      });
      if (context.includes('<wishes-context>')) {
        expect(context, `budget ${budget}`).toContain('</wishes-context>');
      }
    }
  }, 120_000);

  it('adds nothing about wishes without the switch', () => {
    captureTwo(join(repo, '.omc'));

    expect(sessionStartContext({})).not.toContain('[WISHES');
  }, 30_000);
});

describe('omc attention wishes section', () => {
  it('lists the wishes apart and leaves the queue and the notifications as they were', async () => {
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', cwd: repo }]);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${originalPath}`, OMC_ATTENTION: '1', OMC_HOME: join(root, 'home') };
    delete env.OMC_WISHLIST;
    delete env.OMC_STATE_DIR;
    const off = JSON.parse((await attentionCommand({ json: true }, { cwd: repo, env })).stdout) as {
      items: unknown[];
      wishes: unknown[];
    };
    expect(off.wishes).toEqual([]);
    expect(off.items).toHaveLength(1);

    captureTwo(getOmcRoot(repo));
    const on = JSON.parse((await attentionCommand({ json: true }, { cwd: repo, env: { ...env, OMC_WISHLIST: '1' } })).stdout) as {
      items: unknown[];
      wishes: Array<{ wish_key: string }>;
    };

    expect(on.wishes.map((wish) => wish.wish_key)).toEqual(['ux:a', 'ux:b']);
    expect(on.items).toEqual(off.items);
    expect(notify).not.toHaveBeenCalled();
  });

  it('reads the wishes of the project when run from a subdirectory of it', async () => {
    hostRows([{ sessionId: 'A', kind: 'interactive', status: 'waiting', waitingFor: 'permission prompt', cwd: repo }]);
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${originalPath}`, OMC_ATTENTION: '1', OMC_WISHLIST: '1', OMC_HOME: join(root, 'home') };
    delete env.OMC_STATE_DIR;
    captureTwo(getOmcRoot(repo));
    const sub = join(repo, 'src');
    mkdirSync(sub, { recursive: true });

    const result = JSON.parse((await attentionCommand({ json: true }, { cwd: sub, env })).stdout) as {
      wishes: Array<{ wish_key: string }>;
    };
    expect(result.wishes.map((wish) => wish.wish_key)).toEqual(['ux:a', 'ux:b']);
  });
});

describe('omc wish with an unreadable wishes file', () => {
  it('returns one clean line and exit 1 from list and done, not a thrown error', () => {
    // A directory where the file belongs makes the read fail the way a damaged or unreadable file does.
    mkdirSync(join(getOmcRoot(repo), 'state', 'wishes.jsonl'), { recursive: true });
    const on = { OMC_WISHLIST: '1' } as NodeJS.ProcessEnv;

    const listed = wishListCommand({ json: true }, { cwd: repo, env: on });
    expect(listed.code).toBe(1);
    expect(listed.stdout).toContain('cannot read or write the wishes file');

    const done = wishStatusCommand('ux:a', 'done', { cwd: repo, env: on });
    expect(done.code).toBe(1);
    expect(done.stdout).toContain('cannot read or write the wishes file');
  });
});

describe('HUD count', () => {
  it('adds the wish count next to the queue and shows the wishes alone when nothing waits', () => {
    const wishes = [{ wish_key: 'ux:a', kind: 'question', text: 'Keep?', evidence: 'x', bound_agent: 'main', status: 'open', created_at: NOW, updated_at: NOW }];

    expect(renderAttention({ generatedAt: NOW, cwd: repo, host: 'ok', items: [], wishes } as never)).toContain('WISHES 1');
    expect(renderAttention({ generatedAt: NOW, cwd: repo, host: 'ok', items: [], wishes: [], asks: [] })).toBeNull();
  });
});

describe('omc wish commands', () => {
  it('lists, marks done and drops open wishes with OMC_WISHLIST=1, and refuses without it', () => {
    captureTwo(getOmcRoot(repo));
    const on = { OMC_WISHLIST: '1' } as NodeJS.ProcessEnv;

    const listed = wishListCommand({ json: true }, { cwd: repo, env: on });
    expect(listed.code).toBe(0);
    expect((JSON.parse(listed.stdout) as Array<{ wish_key: string }>).map((wish) => wish.wish_key)).toEqual(['ux:a', 'ux:b']);

    expect(wishStatusCommand('ux:a', 'done', { cwd: repo, env: on }).code).toBe(0);
    expect(wishStatusCommand('ux:b', 'dropped', { cwd: repo, env: on }).code).toBe(0);
    expect(wishListCommand({ json: true }, { cwd: repo, env: on }).stdout).toBe('[]');

    expect(wishStatusCommand('ux:none', 'done', { cwd: repo, env: on }).code).toBe(1);

    const off = wishListCommand({ json: false }, { cwd: repo, env: {} as NodeJS.ProcessEnv });
    expect(off.code).toBe(1);
    expect(off.stdout).toContain('OMC_WISHLIST=1');
  });

  it('reads and closes the wishes of the project when run from a subdirectory of it', () => {
    captureTwo(getOmcRoot(repo));
    const sub = join(repo, 'src');
    mkdirSync(sub, { recursive: true });
    const on = { OMC_WISHLIST: '1' } as NodeJS.ProcessEnv;

    const listed = wishListCommand({ json: true }, { cwd: sub, env: on });
    expect((JSON.parse(listed.stdout) as Array<{ wish_key: string }>).map((wish) => wish.wish_key)).toEqual(['ux:a', 'ux:b']);

    expect(wishStatusCommand('ux:a', 'done', { cwd: sub, env: on }).code).toBe(0);
    const left = JSON.parse(wishListCommand({ json: true }, { cwd: repo, env: on }).stdout) as Array<{ wish_key: string }>;
    expect(left.map((wish) => wish.wish_key)).toEqual(['ux:b']);
  });
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** Records one open question and returns its id; a refused question fails the test. */
function captureQuestion(omcRoot: string, question: string, when: Date): string {
  const made = captureAsk(omcRoot, { question, assumption: 'keep going' }, when);
  if (made.status !== 'accepted' || made.ask_id === undefined) throw new Error(`question not accepted: ${made.status}`);
  return made.ask_id;
}

describe('SessionStart open questions', () => {
  const QUESTIONS = ['Keep the old endpoint?', 'Use the cache?', 'Rename the module?', 'Drop the flag?'];

  function sessionStart(env: NodeJS.ProcessEnv, source = 'startup'): { systemMessage: string; additionalContext: string } {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const stdout = execFileSync(process.execPath, [SESSION_START], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: 'wish-questions', cwd: repo }),
      encoding: 'utf-8',
      env: { ...baseEnv(home), ...env },
      timeout: 15000,
    });
    const parsed = JSON.parse(stdout) as { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
    return { systemMessage: parsed.systemMessage ?? '', additionalContext: parsed.hookSpecificOutput?.additionalContext ?? '' };
  }

  it('names the three oldest open questions and counts the rest, with OMC_WISHLIST=1', () => {
    const omcRoot = join(repo, '.omc');
    // Oldest first, one minute apart, so the order does not depend on the clock resolution.
    const ids = QUESTIONS.map((question, index) => captureQuestion(omcRoot, question, new Date(Date.now() - (QUESTIONS.length - index) * 60_000)));

    const { systemMessage, additionalContext } = sessionStart({ OMC_WISHLIST: '1' });
    expect(systemMessage).toContain('4 questions wait');
    expect(ids.slice(0, 3).every((id) => systemMessage.includes(id))).toBe(true);
    expect(systemMessage).not.toContain(ids[3]);
    const listCommand = process.platform === 'win32' ? "$env:OMC_WISHLIST='1'; omc attention --agents" : 'OMC_WISHLIST=1 omc attention --agents';
    expect(systemMessage).toContain(`+1 more: ${listCommand}`);
    expect(systemMessage).toContain('OMC_WISHLIST=1 omc answer');
    // The questions are the person's; the model context gets none of them.
    for (const question of QUESTIONS) expect(additionalContext).not.toContain(question);
  }, 30_000);

  it('adds nothing about questions without the switch', () => {
    const id = captureQuestion(join(repo, '.omc'), 'Keep the old endpoint?', new Date());

    const { systemMessage, additionalContext } = sessionStart({});
    // One question reads `question waits`, so the plural alone would pass with the questions shown: check the singular too.
    expect(systemMessage).not.toContain('question waits');
    expect(systemMessage).not.toContain('questions wait');
    expect(systemMessage).not.toContain('for your answer');
    expect(systemMessage).not.toContain(id);
    expect(additionalContext).not.toContain('Keep the old endpoint?');
  }, 30_000);

  it('leaves out a question older than 14 days and keeps a fresh one', () => {
    const omcRoot = join(repo, '.omc');
    const stale = captureQuestion(omcRoot, 'Keep the old endpoint?', new Date(Date.now() - 15 * DAY_MS));
    const fresh = captureQuestion(omcRoot, 'Use the cache?', new Date());

    const { systemMessage } = sessionStart({ OMC_WISHLIST: '1' });
    expect(systemMessage).toContain(fresh);
    expect(systemMessage).not.toContain(stale);
  }, 30_000);

  it('adds nothing about questions at a compact start', () => {
    for (const question of QUESTIONS) captureQuestion(join(repo, '.omc'), question, new Date());

    expect(sessionStart({ OMC_WISHLIST: '1' }, 'compact').systemMessage).not.toContain('questions wait');
  }, 30_000);
});

describe('askAnswerCommand', () => {
  it('quotes the project for a POSIX shell and sets OMC_WISHLIST=1 for the answer', () => {
    expect(askAnswerCommand('/tmp/a b', 'ask-1', 'linux')).toBe(`cd '/tmp/a b' && OMC_WISHLIST=1 omc answer ask-1 <text>`);
  });
});
