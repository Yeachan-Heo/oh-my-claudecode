import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lockPathFor } from '../../../lib/file-lock.js';
import {
  addRule,
  disableRule,
  enableRule,
  listRules,
  parseRule,
  removeRule,
  type NewRule,
} from '../rules.js';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'event-rules-'));
  file = join(dir, 'rules.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function input(name: string, over: Partial<NewRule> = {}): NewRule {
  return {
    name,
    repo: 'acme/shop',
    on: 'pr-merged',
    filter: {},
    prompt: 'Write release notes.',
    target: { kind: 'session', sessionId: 'sess-1' },
    maxRunsPerDay: 10,
    ...over,
  };
}

/** A rule as stored in the file: a valid one, disabled. */
function stored(name: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...input(name), id: `id-${name}`, enabled: false, ...over };
}

function writeEntries(entries: unknown[]): void {
  writeFileSync(file, JSON.stringify({ rules: entries }));
}

function readEntries(): Array<Record<string, unknown>> {
  return (JSON.parse(readFileSync(file, 'utf8')) as { rules: Array<Record<string, unknown>> }).rules;
}

const NEW_TARGET = { kind: 'new', cwd: '/work/shop', access: 'read', commands: [], maxUsd: 2, claude: 'claude' };
const EDIT_TARGET = { ...NEW_TARGET, access: 'edit' };

describe('event rules file', () => {
  it('adds a rule disabled, with an id, and lists it', () => {
    const rule = addRule(input('ship-notes'), file);
    expect(rule.enabled).toBe(false);
    expect(rule.enabledAt).toBeUndefined();
    expect(rule.id.length).toBeGreaterThan(0);
    expect(listRules(file)).toEqual({ rules: [rule], unreadable: [] });
  });

  it('reads an absent file as no rules', () => {
    expect(listRules(file)).toEqual({ rules: [], unreadable: [] });
  });

  it('lists two good rules and one broken one by name, and keeps the broken one through writes', () => {
    writeEntries([stored('ship-notes'), stored('fix-ci', { on: 'ci-failed', filter: { branch: 'main' } }), stored('broken', { maxRunsPerDay: 500 })]);

    const list = listRules(file);
    expect(list.rules.map((rule) => rule.name)).toEqual(['ship-notes', 'fix-ci']);
    expect(list.unreadable).toEqual([{ name: 'broken', reason: 'maxRunsPerDay must be a whole number from 1 to 100' }]);

    enableRule('fix-ci', file, new Date('2026-12-31T09:00:00Z'));
    removeRule('ship-notes', file);
    addRule(input('third'), file);

    const entries = readEntries();
    expect(entries.map((entry) => entry.name)).toEqual(['fix-ci', 'broken', 'third']);
    expect(entries[1]).toEqual(stored('broken', { maxRunsPerDay: 500 }));
  });

  it('refuses a name already taken, including by an unreadable entry, and writes nothing', () => {
    writeEntries([stored('broken', { maxRunsPerDay: 500 })]);
    const before = readFileSync(file, 'utf8');
    expect(() => addRule(input('broken'), file)).toThrow('rule broken already exists');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('refuses an invalid rule before touching the file', () => {
    expect(() => addRule(input('ship-notes', { maxRunsPerDay: 0 }), file)).toThrow('maxRunsPerDay must be');
    expect(() => readFileSync(file)).toThrow();
  });

  it('names the file when it is not JSON, and does not overwrite it', () => {
    writeFileSync(file, '{not json');
    expect(() => listRules(file)).toThrow(`${file} is not valid JSON`);
    expect(() => addRule(input('ship-notes'), file)).toThrow(`${file} is not valid JSON`);
    expect(readFileSync(file, 'utf8')).toBe('{not json');
  });

  it('names the file when it has no rules list, and does not overwrite it', () => {
    writeFileSync(file, JSON.stringify({ rules: 5 }));
    expect(() => listRules(file)).toThrow(`${file} has no "rules" list`);
    expect(() => disableRule('ship-notes', file)).toThrow(`${file} has no "rules" list`);
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify({ rules: 5 }));
  });

  it('enables a rule and stamps enabledAt; disabling clears it and enabling again stamps a new one', () => {
    addRule(input('ship-notes'), file);
    const on = enableRule('ship-notes', file, new Date('2026-12-31T09:00:00Z'));
    expect(on).toMatchObject({ enabled: true, enabledAt: '2026-12-31T09:00:00.000Z' });

    const off = disableRule('ship-notes', file);
    expect(off.enabled).toBe(false);
    expect(off.enabledAt).toBeUndefined();
    expect(readEntries()[0]).not.toHaveProperty('enabledAt');

    expect(enableRule('ship-notes', file, new Date('2026-12-31T10:00:00Z')).enabledAt).toBe('2026-12-31T10:00:00.000Z');
  });

  it('names a missing rule when enabling, disabling or removing it', () => {
    expect(() => enableRule('ghost', file)).toThrow('no rule named ghost');
    expect(() => disableRule('ghost', file)).toThrow('no rule named ghost');
    expect(() => removeRule('ghost', file)).toThrow('no rule named ghost');
  });

  it('refuses to enable or disable an unreadable rule, but removes it', () => {
    writeEntries([stored('broken', { prompt: 'x'.repeat(4001) })]);
    expect(() => enableRule('broken', file)).toThrow('rule broken is unreadable: prompt is longer than 4000 characters');
    expect(() => disableRule('broken', file)).toThrow('rule broken is unreadable');
    removeRule('broken', file);
    expect(readEntries()).toEqual([]);
  });

  it('lists a rule whose session id is not safe as unreadable, and keeps the other rules', () => {
    writeEntries([stored('good'), stored('escape', { target: { kind: 'session', sessionId: '../x' } })]);

    const list = listRules(file);
    expect(list.rules.map((rule) => rule.name)).toEqual(['good']);
    expect(list.unreadable).toEqual([{ name: 'escape', reason: 'Invalid session ID: path traversal not allowed (../x)' }]);
    expect(() => enableRule('escape', file)).toThrow('rule escape is unreadable');

    removeRule('escape', file);
    expect(readEntries().map((entry) => entry.name)).toEqual(['good']);
  });

  it('refuses a write while another writer holds the lock, and leaves the file as it was', () => {
    writeFileSync(lockPathFor(file), 'held');
    expect(() => addRule(input('ship-notes'), file)).toThrow('Failed to acquire file lock');
    expect(() => readFileSync(file)).toThrow();
  }, 10_000);

  it('keeps every rule added in a row', () => {
    for (let index = 0; index < 10; index += 1) addRule(input(`rule-${index}`), file);
    expect(listRules(file).rules.map((rule) => rule.name)).toEqual(Array.from({ length: 10 }, (_, index) => `rule-${index}`));
  });

  it.skipIf(process.platform === 'win32')('keeps the file private, mode 0600, after each write', () => {
    addRule(input('ship-notes'), file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    enableRule('ship-notes', file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('parseRule', () => {
  it('accepts the edges of every limit', () => {
    expect(() => parseRule(stored('edge-session', { prompt: 'x'.repeat(4000), maxRunsPerDay: 1 }))).not.toThrow();
    expect(() => parseRule(stored('edge-new', { prompt: 'x'.repeat(8000), maxRunsPerDay: 100, target: NEW_TARGET }))).not.toThrow();
    expect(() => parseRule(stored('edge-commands', { target: { ...EDIT_TARGET, commands: ['npm ci', 'npm test', 'git push -u origin HEAD', 'gh pr create --fill'] } }))).not.toThrow();
    expect(() => parseRule(stored('edge-issue', { on: 'issue-opened', filter: { author: 'alice' }, target: EDIT_TARGET }))).not.toThrow();
    expect(() => parseRule(stored('edge-pr', { filter: { pr: 13 } }))).not.toThrow();
  });

  const refusals: Array<[string, Record<string, unknown>, string]> = [
    ['bad name', { name: 'Fix_CI' }, 'invalid rule name "Fix_CI"'],
    ['name too long', { name: 'a'.repeat(41) }, 'invalid rule name'],
    ['repo without owner', { repo: 'shop' }, 'invalid repo "shop"'],
    ['repo with dot-dot', { repo: 'acme/..' }, 'invalid repo'],
    ['pr zero', { filter: { pr: 0 } }, 'pr must be a positive whole number'],
    ['pr with CI event', { on: 'ci-failed', filter: { pr: 3 } }, 'pr only works with pr-merged, not ci-failed'],
    ['label with CI event', { on: 'ci-passed', filter: { label: 'ready' } }, 'label does not apply to ci-passed'],
    ['branch with issue', { on: 'issue-opened', filter: { branch: 'main' } }, 'branch does not apply to issue-opened'],
    ['zero runs a day', { maxRunsPerDay: 0 }, 'maxRunsPerDay must be a whole number from 1 to 100'],
    ['101 runs a day', { maxRunsPerDay: 101 }, 'maxRunsPerDay must be a whole number from 1 to 100'],
    ['fractional runs a day', { maxRunsPerDay: 2.5 }, 'maxRunsPerDay must be a whole number from 1 to 100'],
    ['session prompt too long', { prompt: 'x'.repeat(4001) }, 'prompt is longer than 4000 characters'],
    ['new prompt too long', { prompt: 'x'.repeat(8001), target: NEW_TARGET }, 'prompt is longer than 8000 characters'],
    ['zero max usd', { target: { ...NEW_TARGET, maxUsd: 0 } }, 'maxUsd must be a positive number'],
    ['commands without edit', { target: { ...NEW_TARGET, commands: ['npm test'] } }, 'commands need access edit'],
    [
      'edit on issue without author',
      { on: 'issue-opened', target: EDIT_TARGET },
      '--access edit on issue-opened needs --author: anyone can open an issue',
    ],
    ['eleven commands', { target: { ...EDIT_TARGET, commands: Array(11).fill('npm test') } }, 'at most 10 commands'],
    ['command too long', { target: { ...EDIT_TARGET, commands: [`npm test ${'a'.repeat(112)}`] } }, 'command is longer than 120 characters'],
    ['command with semicolon', { target: { ...EDIT_TARGET, commands: ['npm test; rm x'] } }, 'command "npm test; rm x" has characters outside the allowed set'],
    ['new without claude', { target: { kind: 'new', cwd: '/work/shop', access: 'read', commands: [], maxUsd: 2 } }, 'claude'],
    ['new without max usd', { target: { kind: 'new', cwd: '/work/shop', access: 'read', commands: [], claude: 'claude' } }, 'maxUsd'],
    ['session without id', { target: { kind: 'session' } }, 'sessionId'],
    ['session id with traversal', { target: { kind: 'session', sessionId: '../x' } }, 'path traversal not allowed'],
    ['unknown key', { extra: 1 }, 'Unrecognized'],
  ];

  it.each(refusals)('refuses %s', (_label, over, message) => {
    expect(() => parseRule(stored('fix-ci', over))).toThrow(message);
  });
});
