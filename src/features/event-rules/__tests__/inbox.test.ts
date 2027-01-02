import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addMessage,
  claimMessage,
  confirmMessages,
  hasRuleFor,
  peekMessages,
  removeRuleMessages,
  sessionListening,
} from '../inbox.js';
import { addRule, disableRule, enableRule, type NewRule } from '../rules.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const TSX_LOADER = pathToFileURL(join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const INBOX_URL = pathToFileURL(join(REPO_ROOT, 'src', 'features', 'event-rules', 'inbox.ts')).href;
const CHILD_TIMEOUT_MS = 30_000;
const SESSION = 'sess-1';

let dir: string;
let rulesFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'event-inbox-'));
  rulesFile = join(dir, 'rules.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function message(id: string): { id: string; rule: string; prompt: string; event: string } {
  return { id, rule: 'ship-notes', prompt: 'Write release notes.', event: `PR #${id} merged` };
}

/** Runs `script` as an ES module in a child Node process with the TypeScript loader. */
function runModuleScript(script: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, '--input-type=module', '--eval', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill(), CHILD_TIMEOUT_MS);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('inbox of event-rule messages', () => {
  it('keeps the message fields and the time it was added', () => {
    addMessage(SESSION, message('1'), dir);
    const [stored] = peekMessages(SESSION, dir);
    expect(stored).toMatchObject(message('1'));
    expect(Number.isNaN(Date.parse(stored.addedAt))).toBe(false);
    expect(stored.noticedAt).toBeUndefined();
  });

  it('adds nothing for an id that is already in the inbox', () => {
    expect(addMessage(SESSION, message('1'), dir)).toBe(true);
    expect(addMessage(SESSION, message('1'), dir)).toBe(false);
    expect(peekMessages(SESSION, dir).map((stored) => stored.id)).toEqual(['1']);
  });

  it('keeps the inboxes of two sessions apart', () => {
    addMessage(SESSION, message('1'), dir);
    expect(peekMessages('sess-2', dir)).toEqual([]);
  });

  it('rejects a session id that is not safe to use as a file name', () => {
    expect(() => addMessage('../escape', message('1'), dir)).toThrow();
    expect(() => peekMessages('a/b', dir)).toThrow();
    expect(() => sessionListening('a\\b', dir)).toThrow();
  });

  it('confirms only the listed messages and ignores unknown ids', () => {
    addMessage(SESSION, message('1'), dir);
    addMessage(SESSION, message('2'), dir);
    addMessage(SESSION, message('3'), dir);
    confirmMessages(SESSION, ['2', 'missing'], dir);
    expect(peekMessages(SESSION, dir).map((stored) => stored.id)).toEqual(['1', '3']);
  });

  it('hands a claimed message out once', () => {
    addMessage(SESSION, message('1'), dir);
    expect(claimMessage(SESSION, '1', dir)).toMatchObject(message('1'));
    expect(claimMessage(SESSION, '1', dir)).toBeUndefined();
    expect(peekMessages(SESSION, dir)).toEqual([]);
  });

  it('hands a message out once when two processes claim it at the same time', async () => {
    addMessage(SESSION, message('1'), dir);
    const claimer = `
      const { claimMessage } = await import(${JSON.stringify(INBOX_URL)});
      console.log(JSON.stringify(claimMessage(${JSON.stringify(SESSION)}, '1', ${JSON.stringify(dir)}) ?? null));
    `;
    const runs = await Promise.all([runModuleScript(claimer), runModuleScript(claimer)]);
    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    const claimed = runs.map((run) => JSON.parse(run.stdout.trim().split('\n').pop() ?? 'null'));
    expect(claimed.filter((value) => value !== null)).toHaveLength(1);
    expect(peekMessages(SESSION, dir)).toEqual([]);
  });

  it('keeps every message when two processes add to the same inbox at the same time', async () => {
    const writer = (tag: string) => `
      const { addMessage } = await import(${JSON.stringify(INBOX_URL)});
      for (let i = 0; i < 40; i++) {
        addMessage(${JSON.stringify(SESSION)}, { id: ${JSON.stringify(tag)} + '-' + i, rule: 'r', prompt: 'p', event: 'e' }, ${JSON.stringify(dir)});
      }
    `;
    const runs = await Promise.all([runModuleScript(writer('a')), runModuleScript(writer('b'))]);
    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    const ids = peekMessages(SESSION, dir).map((stored) => stored.id);
    expect(ids).toHaveLength(80);
    expect(new Set(ids).size).toBe(80);
  });
});

describe('removing the messages of a rule', () => {
  it('removes the messages of that rule from every session inbox and keeps the others in order', () => {
    addMessage(SESSION, message('1'), dir);
    addMessage(SESSION, { id: '2', rule: 'other-rule', prompt: 'Other.', event: 'PR #2 merged' }, dir);
    addMessage(SESSION, message('3'), dir);
    addMessage('sess-2', message('4'), dir);
    addMessage('sess-2', { id: '5', rule: 'other-rule', prompt: 'Other.', event: 'PR #5 merged' }, dir);

    removeRuleMessages('ship-notes', dir);

    expect(peekMessages(SESSION, dir).map((stored) => stored.id)).toEqual(['2']);
    expect(peekMessages('sess-2', dir).map((stored) => stored.id)).toEqual(['5']);
  });

  it('does nothing when no session has an inbox yet', () => {
    expect(() => removeRuleMessages('ship-notes', dir)).not.toThrow();
    expect(peekMessages(SESSION, dir)).toEqual([]);
  });
});

describe('session rules and listening', () => {
  const NEW_TARGET: NewRule['target'] = {
    kind: 'new',
    cwd: '/work/shop',
    access: 'read',
    commands: [],
    maxUsd: 2,
    claude: 'claude',
  };

  function ruleInput(name: string, target: NewRule['target']): NewRule {
    return {
      name,
      repo: 'acme/shop',
      on: 'pr-merged',
      filter: {},
      prompt: 'Write release notes.',
      target,
      maxRunsPerDay: 10,
    };
  }

  it('finds a session rule whether it is enabled or not', () => {
    addRule(ruleInput('ship-notes', { kind: 'session', sessionId: SESSION }), rulesFile);
    expect(hasRuleFor(SESSION, rulesFile)).toBe(true);
    enableRule('ship-notes', rulesFile);
    expect(hasRuleFor(SESSION, rulesFile)).toBe(true);
    disableRule('ship-notes', rulesFile);
    expect(hasRuleFor(SESSION, rulesFile)).toBe(true);
  });

  it('does not find a rule for another session or a rule with a new-session target', () => {
    addRule(ruleInput('ship-notes', { kind: 'session', sessionId: 'sess-2' }), rulesFile);
    addRule(ruleInput('new-run', NEW_TARGET), rulesFile);
    expect(hasRuleFor(SESSION, rulesFile)).toBe(false);
  });

  it('reports no rules when the rules file does not exist', () => {
    expect(hasRuleFor(SESSION, rulesFile)).toBe(false);
  });

  it('listens while the waiter record names a live process', () => {
    const root = join(dir, 'pr-watch');
    mkdirSync(root);
    writeFileSync(join(root, `waiter-${SESSION}.json`), JSON.stringify({ pid: process.pid, startMs: 1, lastWakeMs: 0 }));
    expect(sessionListening(SESSION, root)).toBe(true);
  });

  it('does not listen when the waiter process has exited', () => {
    const root = join(dir, 'pr-watch');
    mkdirSync(root);
    const exitedPid = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(join(root, `waiter-${SESSION}.json`), JSON.stringify({ pid: exitedPid, startMs: 1, lastWakeMs: 0 }));
    expect(sessionListening(SESSION, root)).toBe(false);
  });

  it('does not listen without a waiter record, or with an unreadable one', () => {
    const root = join(dir, 'pr-watch');
    mkdirSync(root);
    expect(sessionListening(SESSION, root)).toBe(false);
    writeFileSync(join(root, `waiter-${SESSION}.json`), '{"pid":');
    expect(sessionListening(SESSION, root)).toBe(false);
  });
});
