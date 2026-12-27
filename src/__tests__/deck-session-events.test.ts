import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPTS = join(REPO_ROOT, 'scripts');
const SESSION_ID = 'deck-test-session-1';
const SURFACE = 'surface-7f3a';
const WORKSPACE = 'workspace-19c2';

interface Sandbox {
  root: string;
  omcHome: string;
  claudeConfigDir: string;
}

let sandbox: Sandbox;

function enableDeck(enabled: boolean): void {
  mkdirSync(sandbox.claudeConfigDir, { recursive: true });
  writeFileSync(join(sandbox.claudeConfigDir, '.omc-config.json'), JSON.stringify({ deck: { enabled } }));
}

function entryPath(): string {
  return join(sandbox.omcHome, 'state', 'deck', `${SESSION_ID}.json`);
}

function writeEntry(kind: string, overrides: Record<string, unknown> = {}): void {
  mkdirSync(join(sandbox.omcHome, 'state', 'deck'), { recursive: true });
  writeFileSync(entryPath(), JSON.stringify({ id: 'evt-1', kind, session_id: SESSION_ID, cmux: { CMUX_SURFACE_ID: SURFACE }, ...overrides }));
}

function runHook(script: string, args: string[], payload: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
    cwd: sandbox.root,
    input: JSON.stringify({ session_id: SESSION_ID, cwd: sandbox.root, ...payload }),
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      HOME: sandbox.root,
      OMC_HOME: sandbox.omcHome,
      CLAUDE_CONFIG_DIR: sandbox.claudeConfigDir,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      CLAUDE_PROJECT_DIR: sandbox.root,
      ...extraEnv,
    },
  });
  if (result.status === null) throw new Error(`${script} did not exit: ${result.error?.message ?? result.signal}`);
  return result;
}

const permissionPayload = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm publish' } };
const cmuxEnv = { CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE };

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'omc-deck-'));
  sandbox = { root, omcHome: join(root, 'omc'), claudeConfigDir: join(root, 'claude') };
});

afterEach(() => {
  rmSync(sandbox.root, { recursive: true, force: true });
});

describe('session-events deck entry (hook side)', () => {
  it('writes a permission entry with the event id, the tool name and the surface and workspace variables when deck.enabled is true', () => {
    enableDeck(true);
    const result = runHook('session-events.mjs', ['deck'], permissionPayload, { ...cmuxEnv, CMUX_SOCKET_PASSWORD: 'hunter2' });
    expect(result.status).toBe(0);
    const raw = readFileSync(entryPath(), 'utf8');
    const entry = JSON.parse(raw);
    expect(entry.kind).toBe('permission');
    expect(entry.tool_name).toBe('Bash');
    expect(entry.session_id).toBe(SESSION_ID);
    expect(typeof entry.id).toBe('string');
    expect(entry.id.length).toBeGreaterThan(0);
    expect(entry.cmux).toEqual({ CMUX_SURFACE_ID: SURFACE, CMUX_WORKSPACE_ID: WORKSPACE });
    expect(raw).not.toContain('hunter2');
    expect(typeof entry.host_pid).toBe('number');
    expect(typeof entry.created_at).toBe('string');
  });

  it.skipIf(process.platform === 'win32')('stores the entry with mode 0600', () => {
    enableDeck(true);
    runHook('session-events.mjs', ['deck'], permissionPayload, cmuxEnv);
    expect(statSync(entryPath()).mode & 0o777).toBe(0o600);
  });

  it('registers the deck hooks as async, so a permission dialog does not wait for them', () => {
    const config = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ args?: string[]; async?: boolean }> }>>;
    };
    const deckHooks = ['PermissionRequest', 'Notification'].flatMap((event) =>
      (config.hooks[event] ?? []).flatMap((group) => group.hooks.filter((hook) => hook.args?.includes('deck'))),
    );
    expect(deckHooks).toHaveLength(2);
    for (const hook of deckHooks) expect(hook.async).toBe(true);
  });

  it('writes nothing when deck.enabled is false or the config is absent', () => {
    const absent = runHook('session-events.mjs', ['deck'], permissionPayload, cmuxEnv);
    expect(absent.status).toBe(0);
    expect(existsSync(entryPath())).toBe(false);

    enableDeck(false);
    const disabled = runHook('session-events.mjs', ['deck'], permissionPayload, cmuxEnv);
    expect(disabled.status).toBe(0);
    expect(existsSync(entryPath())).toBe(false);
  });

  it('writes an idle entry for a Notification with the idle_prompt matcher', () => {
    enableDeck(true);
    runHook('session-events.mjs', ['deck'], { hook_event_name: 'Notification', notification_type: 'idle_prompt' }, cmuxEnv);
    expect(JSON.parse(readFileSync(entryPath(), 'utf8')).kind).toBe('idle');
  });

  it('writes nothing for a payload that is not a deck event', () => {
    enableDeck(true);
    runHook('session-events.mjs', ['deck'], { hook_event_name: 'PostToolUse', tool_name: 'Bash' }, cmuxEnv);
    expect(existsSync(entryPath())).toBe(false);
  });

  it('masks secrets in the question text of an AskUserQuestion entry', async () => {
    enableDeck(true);
    const { writeDeckEntry } = await import('../../scripts/lib/deck-events.mjs');
    const previous = { ...process.env };
    try {
      Object.assign(process.env, { OMC_HOME: sandbox.omcHome, CLAUDE_CONFIG_DIR: sandbox.claudeConfigDir, ...cmuxEnv });
      writeDeckEntry({
        sessionId: SESSION_ID,
        kind: 'question',
        toolName: 'AskUserQuestion',
        question: 'Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789 for the push?',
        env: process.env,
      });
    } finally {
      process.env = previous;
    }
    const entry = JSON.parse(readFileSync(entryPath(), 'utf8'));
    expect(entry.kind).toBe('question');
    expect(entry.question).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(entry.question).toContain('for the push?');
  });

  it('masks a credential pattern before a stored secret literal inside its field name', async () => {
    enableDeck(true);
    const { setSecret } = await import('../../scripts/lib/secret-store.mjs');
    setSecret(join(sandbox.omcHome, 'secrets'), { name: 'DECK_PASS', kind: 'env', value: 'PASS', allowedHosts: [] });
    runHook('pre-tool-enforcer.mjs', [], {
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Use PASSWORD=private-alphabetic-value?' }] },
      tool_use_id: 'toolu_mask',
    }, { ...cmuxEnv, OMC_ENABLE_TOOLS: 'secrets' });
    const raw = readFileSync(entryPath(), 'utf8');
    expect(raw).not.toContain('private-alphabetic-value');
    const entry = JSON.parse(raw);
    expect(entry.question).not.toContain('private-alphabetic-value');
    expect(entry.question).toContain('***');
  });

  it('refuses a question entry while the secret store cannot be read, so no raw question is persisted', () => {
    enableDeck(true);
    mkdirSync(join(sandbox.omcHome, 'secrets'), { recursive: true });
    writeFileSync(join(sandbox.omcHome, 'secrets', 'store.json'), '{ "version": 1, "entries": [');
    const result = runHook('pre-tool-enforcer.mjs', [], {
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Use secret-phrase-abc for the push?' }] },
      tool_use_id: 'toolu_unreadable',
    }, { ...cmuxEnv, OMC_ENABLE_TOOLS: 'secrets' });
    expect(result.status).toBe(0);
    expect(existsSync(entryPath())).toBe(false);
  });

  it('writeDeckEntry refuses a question when the secret store cannot be read, and keeps a permission entry', async () => {
    enableDeck(true);
    mkdirSync(join(sandbox.omcHome, 'secrets'), { recursive: true });
    writeFileSync(join(sandbox.omcHome, 'secrets', 'store.json'), '{ "version": 1, "entries": [');
    const { writeDeckEntry } = await import('../../scripts/lib/deck-events.mjs');
    const previous = { ...process.env };
    try {
      Object.assign(process.env, { OMC_HOME: sandbox.omcHome, CLAUDE_CONFIG_DIR: sandbox.claudeConfigDir, OMC_ENABLE_TOOLS: 'secrets', ...cmuxEnv });
      const questionEntry = writeDeckEntry({
        sessionId: SESSION_ID,
        kind: 'question',
        toolName: 'AskUserQuestion',
        question: 'Use secret-phrase-abc for the push?',
        env: process.env,
      });
      expect(questionEntry).toBeNull();
      expect(existsSync(entryPath())).toBe(false);
      const permissionEntry = writeDeckEntry({
        sessionId: SESSION_ID,
        kind: 'permission',
        toolName: 'Bash',
        toolInput: { command: 'npm publish' },
        env: process.env,
      });
      expect(permissionEntry).not.toBeNull();
      expect(JSON.parse(readFileSync(entryPath(), 'utf8')).kind).toBe('permission');
    } finally {
      process.env = previous;
    }
  });

  describe('credential and stored secret masks keep the union of covered characters', () => {
    const cases = [
      { label: 'a space in the stored value', secrets: ['violet harbor lantern'], question: 'Use PASSWORD=violet harbor lantern?', fragments: ['violet', 'harbor', 'lantern'] },
      { label: 'a semicolon and ampersand in the stored value', secrets: ['violet;harbor&lantern'], question: 'Use PASSWORD=violet;harbor&lantern?', fragments: ['violet', 'harbor', 'lantern'] },
      { label: 'a comma and quote in the stored value', secrets: ['violet,harbor"lantern'], question: 'Use TOKEN=violet,harbor"lantern ok?', fragments: ['violet', 'harbor', 'lantern'] },
      { label: 'a stored literal inside a credential field name', secrets: ['PASS'], question: 'Use PASSWORD=private-alphabetic-value?', fragments: ['private-alphabetic-value'] },
    ];

    it.each(cases)('masks the whole secret for $label', async ({ secrets, question, fragments }) => {
      enableDeck(true);
      const { setSecret } = await import('../../scripts/lib/secret-store.mjs');
      secrets.forEach((value, index) => {
        setSecret(join(sandbox.omcHome, 'secrets'), { name: `DECK_UNION_${index}`, kind: 'env', value, allowedHosts: [] });
      });
      runHook('pre-tool-enforcer.mjs', [], {
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question }] },
        tool_use_id: 'toolu_union',
      }, { ...cmuxEnv, OMC_ENABLE_TOOLS: 'secrets' });
      const raw = readFileSync(entryPath(), 'utf8');
      const entry = JSON.parse(raw);
      for (const fragment of fragments) {
        expect(raw).not.toContain(fragment);
        expect(entry.question).not.toContain(fragment);
      }
    });

    it('masks overlapping stored secrets and leaves no fragment of either', async () => {
      enableDeck(true);
      const { setSecret } = await import('../../scripts/lib/secret-store.mjs');
      setSecret(join(sandbox.omcHome, 'secrets'), { name: 'DECK_OVERLAP_A', kind: 'env', value: 'violet harbor', allowedHosts: [] });
      setSecret(join(sandbox.omcHome, 'secrets'), { name: 'DECK_OVERLAP_B', kind: 'env', value: 'harbor lantern', allowedHosts: [] });
      runHook('pre-tool-enforcer.mjs', [], {
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Note violet harbor lantern here?' }] },
        tool_use_id: 'toolu_overlap',
      }, { ...cmuxEnv, OMC_ENABLE_TOOLS: 'secrets' });
      const raw = readFileSync(entryPath(), 'utf8');
      const entry = JSON.parse(raw);
      for (const fragment of ['violet', 'harbor', 'lantern']) {
        expect(raw).not.toContain(fragment);
        expect(entry.question).not.toContain(fragment);
      }
    });

    it('masks adjacent stored secrets next to each other with no gap', async () => {
      enableDeck(true);
      const { setSecret } = await import('../../scripts/lib/secret-store.mjs');
      setSecret(join(sandbox.omcHome, 'secrets'), { name: 'DECK_ADJACENT_A', kind: 'env', value: 'alpha', allowedHosts: [] });
      setSecret(join(sandbox.omcHome, 'secrets'), { name: 'DECK_ADJACENT_B', kind: 'env', value: 'beta', allowedHosts: [] });
      runHook('pre-tool-enforcer.mjs', [], {
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Is alphabeta ok?' }] },
        tool_use_id: 'toolu_adjacent',
      }, { ...cmuxEnv, OMC_ENABLE_TOOLS: 'secrets' });
      const raw = readFileSync(entryPath(), 'utf8');
      const entry = JSON.parse(raw);
      for (const fragment of ['alpha', 'beta']) {
        expect(raw).not.toContain(fragment);
        expect(entry.question).not.toContain(fragment);
      }
    });

    it('masks adjacent stored secrets and several stored secrets at once', async () => {
      enableDeck(true);
      const { setSecret } = await import('../../scripts/lib/secret-store.mjs');
      const stored = ['violet harbor', 'lantern', 'amber cedar', 'cedar']; // lantern follows violet harbor with one space between
      stored.forEach((value, index) => {
        setSecret(join(sandbox.omcHome, 'secrets'), { name: `DECK_MULTI_${index}`, kind: 'env', value, allowedHosts: [] });
      });
      runHook('pre-tool-enforcer.mjs', [], {
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: { questions: [{ question: 'Use PASSWORD=violet harbor lantern and TOKEN=amber cedar?' }] },
        tool_use_id: 'toolu_multi',
      }, { ...cmuxEnv, OMC_ENABLE_TOOLS: 'secrets' });
      const raw = readFileSync(entryPath(), 'utf8');
      const entry = JSON.parse(raw);
      for (const fragment of ['violet', 'harbor', 'lantern', 'amber', 'cedar']) {
        expect(raw).not.toContain(fragment);
        expect(entry.question).not.toContain(fragment);
      }
    });
  });
});

describe('session-events deck entry (cleanup in the existing hooks)', () => {
  it('PostToolUse of the same tool removes the entry; without an entry its output is unchanged', () => {
    enableDeck(true);
    const payload = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a', stderr: '', interrupted: false, isImage: false }, tool_use_id: 'toolu_1' };
    const without = runHook('post-tool-verifier.mjs', [], payload);
    writeEntry('permission', { tool_name: 'Bash', tool_use_id: 'toolu_1' });
    const withEntry = runHook('post-tool-verifier.mjs', [], payload, cmuxEnv);
    expect(existsSync(entryPath())).toBe(false);
    expect(withEntry.stdout).toBe(without.stdout);
    expect(withEntry.status).toBe(without.status);
  });

  it('PostToolUse of another tool keeps a pending permission of a parallel call', () => {
    enableDeck(true);
    writeEntry('permission', { tool_name: 'Bash', tool_use_id: 'toolu_bash' });
    runHook('post-tool-verifier.mjs', [], {
      hook_event_name: 'PostToolUse',
      tool_name: 'Grep',
      tool_input: { pattern: 'x' },
      tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false },
      tool_use_id: 'toolu_grep',
    });
    expect(existsSync(entryPath())).toBe(true);
  });

  it('a finished Bash call with other input keeps a pending Bash permission that has no tool_use_id', () => {
    enableDeck(true);
    runHook('session-events.mjs', ['deck'], permissionPayload, cmuxEnv);
    expect(JSON.parse(readFileSync(entryPath(), 'utf8')).tool_input_digest).toEqual(expect.any(String));
    runHook('post-tool-verifier.mjs', [], {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_response: { stdout: 'a', stderr: '', interrupted: false, isImage: false },
    });
    expect(JSON.parse(readFileSync(entryPath(), 'utf8')).tool_name).toBe('Bash');
  });

  it('the finished Bash call with the input of the pending permission removes it when neither side has a tool_use_id', () => {
    enableDeck(true);
    runHook('session-events.mjs', ['deck'], permissionPayload, cmuxEnv);
    runHook('post-tool-verifier.mjs', [], {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm publish' },
      tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false },
    });
    expect(existsSync(entryPath())).toBe(false);
  });

  it('PostToolUseFailure removes the entry of the failed tool', () => {
    enableDeck(true);
    writeEntry('permission', { tool_name: 'Bash', tool_use_id: 'toolu_3' });
    runHook('post-tool-use-failure.mjs', [], {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      tool_use_id: 'toolu_3',
      error: 'Exit code 1',
      is_interrupt: false,
    });
    expect(existsSync(entryPath())).toBe(false);
  });

  it('SessionEnd removes the entry of the session that ends', () => {
    enableDeck(true);
    writeEntry('idle', { tool_name: null });
    const result = runHook('session-end.mjs', [], { reason: 'prompt_input_exit' });
    expect(result.status).toBe(0);
    expect(existsSync(entryPath())).toBe(false);
  });

  it('UserPromptSubmit removes the entry', () => {
    enableDeck(true);
    writeEntry('permission');
    const result = runHook('keyword-detector.mjs', [], { hook_event_name: 'UserPromptSubmit', prompt: 'what does src/a.ts do?' });
    expect(result.status).toBe(0);
    expect(existsSync(entryPath())).toBe(false);
  });

  it('Stop without a block removes the entry', () => {
    enableDeck(true);
    writeEntry('idle');
    const result = runHook('persistent-mode.mjs', [], { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'Done.' });
    expect(result.status).toBe(0);
    expect(existsSync(entryPath())).toBe(false);
  });

  it('Stop that returns through the stop_hook_active guard still removes the entry', () => {
    enableDeck(true);
    writeEntry('idle');
    const result = runHook('persistent-mode.mjs', [], { hook_event_name: 'Stop', stop_hook_active: true, last_assistant_message: 'Done.' });
    expect(result.status).toBe(0);
    expect(existsSync(entryPath())).toBe(false);
  });

  it('keeps a pending question when the permission dialog of AskUserQuestion follows it', () => {
    enableDeck(true);
    writeEntry('question', { tool_name: 'AskUserQuestion', question: 'Which branch?' });
    runHook('session-events.mjs', ['deck'], { hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: [] } }, cmuxEnv);
    const entry = JSON.parse(readFileSync(entryPath(), 'utf8'));
    expect(entry.kind).toBe('question');
    expect(entry.question).toBe('Which branch?');
  });

  it('AskUserQuestion writes a question entry through the pre-tool enforcer', () => {
    enableDeck(true);
    runHook('pre-tool-enforcer.mjs', [], {
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which branch to use?' }] },
      tool_use_id: 'toolu_2',
    }, cmuxEnv);
    const entry = JSON.parse(readFileSync(entryPath(), 'utf8'));
    expect(entry.kind).toBe('question');
    expect(entry.tool_name).toBe('AskUserQuestion');
    expect(entry.question).toContain('Which branch to use?');
  });

  it('writes one line per question of an AskUserQuestion call, so the first question is the first line', () => {
    enableDeck(true);
    runHook('pre-tool-enforcer.mjs', [], {
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which branch?' }, { question: 'Which env?' }] },
      tool_use_id: 'toolu_3',
    }, cmuxEnv);
    const entry = JSON.parse(readFileSync(entryPath(), 'utf8'));
    expect(entry.question).toBe('Which branch?\nWhich env?');
  });
});
