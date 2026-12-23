import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { callCoordinatorTool } from '../tools.js';
import { findEntry, readRegistry, updateRegistry, type RegistryEntry } from '../registry.js';
import { coordinatorStateDir } from '../paths.js';
import { runSetup } from '../setup.js';
import { readAllEvents } from '../events.js';
import { sessionCoordinatorCommand } from '../../cli/commands/session-coordinator.js';
import { quote } from '../../../scripts/lib/bg-session.mjs';
import {
  appendCoordinatorEvent,
  coordinatorAnswerPath,
  coordinatorEventsPath,
  coordinatorGatePath,
  writeCoordinatorFile,
} from '../../../scripts/lib/coordinator-events.mjs';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';

// A stand-in for the claude command: it logs every argv, prints the host rows of FAKE_AGENTS for `agents --json`, and prints
// `backgrounded · <id>` for a start and for a resume (the first 8 characters of the session id).
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.ARGV_LOG, JSON.stringify(argv) + '\\n');
if (argv[0] === 'agents') {
  // FAKE_AGENTS_FAIL names a flag file: a resume writes it, and from then on the host list read fails.
  if (process.env.FAKE_AGENTS_FAIL && fs.existsSync(process.env.FAKE_AGENTS_FAIL)) process.exit(1);
  process.stdout.write(fs.readFileSync(process.env.FAKE_AGENTS, 'utf8'));
} else if (argv.includes('--bg')) {
  if (argv.includes('--resume') && process.env.FAKE_AGENTS_FAIL) fs.writeFileSync(process.env.FAKE_AGENTS_FAIL, '');
  const id = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1].slice(0, 8) : '7c5dcf5d';
  process.stdout.write('backgrounded \\u00b7 ' + id + '\\n');
}
`;

const CALL = { mutations: true };
const SESSION_ID = '11111111-aaaa-bbbb-cccc-000000000001';
const saved: Record<string, string | undefined> = {};
let root: string;
let project: string;
let outside: string;
let argvLog: string;
let agentsFile: string;
let starter: string;

function setEnv(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) {
    saved[key] ??= process.env[key];
    process.env[key] = value;
  }
}

function runs(): string[][] {
  try {
    return readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
  } catch {
    return [];
  }
}

function writeAgents(rows: Array<Record<string, unknown>>): void {
  writeFileSync(agentsFile, JSON.stringify(rows));
}

function addEntry(entry: Partial<RegistryEntry> & { key: string }): void {
  updateRegistry((entries) => ({
    entries: [...entries.filter((item) => item.key !== entry.key), {
      id: null, sessionId: null, settingsPath: null, cwd: project, idempotencyKey: null, name: entry.key, profile: null,
      registered: false, forked: false, createdAt: '', updatedAt: '', ...entry,
    } as RegistryEntry],
    value: undefined,
  }));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'coordinator-fixes-'));
  project = join(root, 'project');
  outside = mkdtempSync(join(tmpdir(), 'coordinator-outside-'));
  mkdirSync(project, { recursive: true });
  const config = join(root, 'claude-config');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, '.claude.json'), JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: true } } }));
  writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ coordinator: { enabled: true } }));
  starter = join(root, 'claude');
  writeFileSync(starter, FAKE);
  chmodSync(starter, 0o755);
  argvLog = join(root, 'argv.log');
  agentsFile = join(root, 'agents.json');
  writeAgents([]);
  setEnv({
    OMC_HOME: join(root, 'omc-home'),
    CLAUDE_CONFIG_DIR: config,
    OMC_JEV_SESSION_STARTER: starter,
    OMC_COORDINATOR_MCP_ROOTS: root,
    OMC_JEV_POOL: '0',
    ARGV_LOG: argvLog,
    FAKE_AGENTS: agentsFile,
  });
});

beforeEach(() => {
  rmSync(argvLog, { force: true });
  rmSync(coordinatorStateDir(), { recursive: true, force: true });
  writeAgents([]);
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('read_status by registry key', () => {
  it('finds the host row of a started session by its registry key, not only by the host id', async () => {
    writeAgents([{ id: '7c5dcf5d', sessionId: SESSION_ID, state: 'done', cwd: project }]);
    addEntry({ key: 'ctl-read-status', id: '7c5dcf5d' });
    const result = await callCoordinatorTool('read_status', { session: 'ctl-read-status' }, CALL);
    expect(result).toMatchObject({ ok: true, data: { session: { id: '7c5dcf5d', registered: true } } });
  });
});

describe('send_prompt', () => {
  it('returns after_seq (the log end before the send) and the same id the host resumed', async () => {
    writeAgents([{ id: '11111111', sessionId: SESSION_ID, state: 'done', cwd: project }]);
    addEntry({ key: 'ctl-send', id: '11111111', sessionId: SESSION_ID });
    const result = await callCoordinatorTool('send_prompt', { session: 'ctl-send', prompt: 'continue' }, CALL);
    expect(result).toMatchObject({ ok: true, data: { key: 'ctl-send', after_seq: 0, id: '11111111', forked: false } });
    expect(runs().at(-1)).toEqual(expect.arrayContaining(['--resume', SESSION_ID]));
  });

  it('keeps the send when the host list cannot be read after a fork: the prompt goes once, the registry takes the new id, and the copy has no full id yet', async () => {
    const failFlag = join(root, 'agents-fail-after-resume');
    const sessionId = '22222222-bbbb-cccc-dddd-000000000002';
    rmSync(failFlag, { force: true });
    writeAgents([{ id: '11111111', sessionId, state: 'done', cwd: project }]);
    addEntry({ key: 'ctl-send-fork', id: '11111111', sessionId });
    setEnv({ FAKE_AGENTS_FAIL: failFlag });
    try {
      const result = await callCoordinatorTool('send_prompt', { session: 'ctl-send-fork', prompt: 'continue' }, CALL);
      expect(result).toMatchObject({ ok: true, data: { key: 'ctl-send-fork', id: '22222222', forked: true } });
      expect(runs().filter((argv) => argv.includes('--resume'))).toHaveLength(1);
      expect(findEntry(readRegistry(), 'ctl-send-fork')).toMatchObject({ id: '22222222', sessionId: null, forked: true });
    } finally {
      delete process.env.FAKE_AGENTS_FAIL;
    }
  });

  it('refuses a session whose directory is outside OMC_COORDINATOR_MCP_ROOTS, with no resume', async () => {
    writeAgents([{ id: '22222222', sessionId: 'sess-out-send', state: 'done', cwd: outside }]);
    addEntry({ key: 'ctl-outside', id: '22222222', sessionId: 'sess-out-send', cwd: outside });
    const result = await callCoordinatorTool('send_prompt', { session: 'ctl-outside', prompt: 'continue' }, CALL);
    expect(result).toMatchObject({ ok: false, error: { code: 'root_not_allowed' } });
    expect(runs().some((argv) => argv.includes('--resume'))).toBe(false);
  });
});

describe('register_session', () => {
  it('registers a session inside the roots and refuses one outside them', async () => {
    writeAgents([
      { id: '33333333', sessionId: 'sess-in-roots', state: 'done', cwd: project },
      { id: '44444444', sessionId: 'sess-outside-roots', state: 'done', cwd: outside },
    ]);
    expect(await callCoordinatorTool('register_session', { session_id: 'sess-in-roots' }, CALL)).toMatchObject({ ok: true, data: { registered: true } });
    expect(await callCoordinatorTool('register_session', { session_id: 'sess-outside-roots' }, CALL)).toMatchObject({ ok: false, error: { code: 'root_not_allowed' } });
  });
});

describe('start_session', () => {
  it('refuses a prompt that starts with / or !, as send_prompt does', async () => {
    expect(await callCoordinatorTool('start_session', { cwd: project, prompt: '/compact' }, CALL)).toMatchObject({ ok: false, error: { code: 'prompt_not_allowed' } });
    expect(await callCoordinatorTool('start_session', { cwd: project, prompt: '!ls' }, CALL)).toMatchObject({ ok: false, error: { code: 'prompt_not_allowed' } });
  });

  it('writes the model and the permission mode into its settings file, so a resume keeps them', async () => {
    const result = await callCoordinatorTool('start_session', { cwd: project, prompt: 'plan it', model: 'opus-x', permission_mode: 'plan', name: 'ctl-settings' }, CALL);
    expect(result).toMatchObject({ ok: true });
    const start = runs().find((argv) => argv.includes('--bg') && !argv.includes('--resume'));
    expect(start).toBeDefined();
    const settings = JSON.parse(readFileSync(start?.[start.indexOf('--settings') + 1] as string, 'utf8')) as { model?: string; permissions?: Record<string, unknown> };
    expect(settings.model).toBe('opus-x');
    expect(settings.permissions).toEqual({ defaultMode: 'plan' });
  });
});

describe('setup', () => {
  it('quotes both paths of the registration line, so a path with a space stays one argument', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coordinator-bundle with space-'));
    const bundle = join(dir, 'session-coordinator-mcp.cjs');
    writeFileSync(bundle, '');
    const result = await runSetup({ client: 'claude' }, process.env, bundle);
    expect(result.exitCode).toBe(0);
    expect(result.lines[0]).toBe(`claude mcp add --scope user omc_coordinator -- ${quote(process.execPath)} ${quote(bundle)}`);
    expect(result.lines[0]).toContain(`"${bundle}"`);
    rmSync(dir, { recursive: true, force: true });
  });

  it('setup --check and --smoke need no --client; a registration without one is the usage error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    setEnv({ OMC_JEV_SESSION_STARTER: join(root, 'no-such-claude') });
    try {
      expect(await sessionCoordinatorCommand('setup', ['--check'])).toBe(1);
      expect(await sessionCoordinatorCommand('setup', [])).toBe(2);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('usage:'));
    } finally {
      errors.mockRestore();
      logs.mockRestore();
      setEnv({ OMC_JEV_SESSION_STARTER: starter });
    }
  });
});

describe('submit_answer with masked text', () => {
  it('accepts the masked question and label the controller reads, and stores the original ones', async () => {
    // 'key: abc123' is changed by the mask (to 'key: ***'), so the label the controller sends is the masked one.
    const question = 'Which key: ctrl+k, ctrl+p or key: abc123?';
    const id = 'ctl-question-1';
    writeCoordinatorFile(coordinatorGatePath(id), { id, key: 'ctl-gate-key', type: 'question', questions: [{ question, options: [{ label: 'ctrl+k' }, { label: 'ctrl+p' }, { label: 'key: abc123' }] }] });
    const result = await callCoordinatorTool('submit_answer', { question_id: id, answers: { [maskSecrets(question)]: maskSecrets('key: abc123') } }, CALL);
    expect(result).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(coordinatorAnswerPath(id), 'utf8')).answers).toEqual({ [question]: 'key: abc123' });
  });
});

describe('event log', () => {
  it('a row written after a torn row starts on its own line, so only the torn row is lost', () => {
    const key = 'ctl-torn';
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'before' });
    appendFileSync(coordinatorEventsPath(key), '{"type":"torn');
    appendCoordinatorEvent(key, { type: 'status', session_id: 's', note: 'after' });
    expect(readAllEvents(key).map((event) => event.note)).toEqual(['before', 'after']);
  });
});

describe('bundle', () => {
  it('the session bg helper does not import the resolver, whose main block would enter the coordinator bundle', () => {
    expect(readFileSync(join(process.cwd(), 'scripts', 'lib', 'bg-session.mjs'), 'utf8')).not.toContain('jev-resolve');
  });
});
