/* global process, Buffer, URL */
/**
 * Session journal (scripts/lib/session-journal.mjs): the events of a session kept per session and agent, the block that
 * SessionStart adds after a compaction with OMC_COMPACT_STATE=1, the session_resume tool that reads a row back, and the
 * hooks that write the journal. The journal keeps only masked text.
 */

import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { deriveCompactionEvents, recordCompactionState } from '../../scripts/lib/jev-compaction-state.mjs';
import {
  journalBlock, JOURNAL_HEADER, journalPath, NOT_USER_PREFIXES, readJournal, recordPrompt, recordToolEvent, sessionResume,
} from '../../scripts/lib/session-journal.mjs';
import { buildAllTools } from '../mcp/tool-registry.js';
import { sessionResumeTool } from '../tools/session-history-tools.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const REPO = join(__dirname, '..', '..');
const SESSION_START = join(REPO, 'scripts', 'session-start.mjs');
const KEYWORD_DETECTOR = join(REPO, 'scripts', 'keyword-detector.mjs');
const JOURNAL_MODULE = pathToFileURL(join(REPO, 'scripts', 'lib', 'session-journal.mjs')).href;
const execFileAsync = promisify(execFile);

const ON = { OMC_COMPACT_STATE: '1' };
const SHA = '0123456789abcdef0123456789abcdef01234567';
const BLOCK_MAX_BYTES = 2048;
const bytes = (text) => Buffer.byteLength(text, 'utf8');

// Longer than 640 bytes: the journal keeps it whole, and the block names it with a pointer.
const PROMPT_A = ('Please refactor the parser module and keep the old tests green. Note the commit ' + SHA + ' in the summary. ').repeat(8).trim();
const PROMPT_B = 'Now fix the failing test in parser.ts please.';

let root;
let stateRoot;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-session-journal-'));
  stateRoot = join(root, '.omc');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// The scenario of the step: prompt A, three edits of foo.ts, a failing npm test, one open task, prompt B.
function scenario(sid = 's1', dir = stateRoot) {
  recordPrompt(dir, sid, null, PROMPT_A, ON);
  for (let i = 0; i < 3; i += 1) {
    recordToolEvent('post', { session_id: sid, tool_name: 'Edit', tool_input: { file_path: 'foo.ts' } }, dir, { env: ON });
  }
  recordToolEvent('failure', {
    session_id: sid, tool_name: 'Bash', tool_input: { command: 'npm test' }, error: 'exit code 1: 2 tests failed',
  }, dir, { env: ON });
  recordToolEvent('post', {
    session_id: sid, tool_name: 'TodoWrite', tool_input: { todos: [{ content: 'Port the journal', status: 'in_progress' }] },
  }, dir, { env: ON });
  recordPrompt(dir, sid, null, PROMPT_B, ON);
}

describe('session journal: writing', () => {
  it('keeps masked prompts, edits, failed commands and task lists, one journal per session', () => {
    scenario();
    const rows = readJournal(stateRoot, 's1');
    expect(rows.map((row) => row.t)).toEqual(['prompt', 'file', 'file', 'file', 'error', 'tasks', 'prompt']);
    expect(rows[0].text).toContain('***');
    expect(rows[0].text).not.toContain(SHA);
    expect(readJournal(stateRoot, 's2')).toEqual([]);
  });

  it('gives each row a seq from its line and a turn that counts the prompts before it', () => {
    scenario();
    const rows = readJournal(stateRoot, 's1');
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rows.map((row) => row.turn)).toEqual([0, 1, 1, 1, 1, 1, 1]);
  });

  it('writes no prompt row for text that is not the words of the user', () => {
    for (const prefix of NOT_USER_PREFIXES) recordPrompt(stateRoot, 's1', null, `${prefix} something`, ON);
    expect(readJournal(stateRoot, 's1').filter((row) => row.t === 'prompt')).toEqual([]);
  });

  it('writes no row for a shell command that is not git', () => {
    recordToolEvent('post', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' } }, stateRoot, { env: ON });
    recordToolEvent('post', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'git commit -m "wip"' } }, stateRoot, { env: ON });
    expect(readJournal(stateRoot, 's1').map((row) => row.t)).toEqual(['git']);
  });

  it('stops appending to a journal of 4 MiB or more', () => {
    const path = journalPath(stateRoot, 'big');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'x'.repeat(4 * 1024 * 1024));
    recordPrompt(stateRoot, 'big', null, PROMPT_B, ON);
    expect(statSync(path).size).toBe(4 * 1024 * 1024);
  });

  it('removes the journal files of a session idle for 30 days, and keeps the others', async () => {
    scenario('old', stateRoot);
    scenario('new', stateRoot);
    const dir = join(stateRoot, 'state', 'session-journal');
    const past = new Date(Date.now() - 31 * 24 * 3600 * 1000);
    for (const name of readdirSync(dir)) if (name.startsWith('old--')) utimesSync(join(dir, name), past, past);
    const { pruneSessionJournals } = await import(JOURNAL_MODULE);
    pruneSessionJournals(stateRoot);
    expect(readdirSync(dir).filter((name) => name.startsWith('old--'))).toEqual([]);
    expect(readJournal(stateRoot, 'new')).toHaveLength(7);
  });

  it('writes nothing while the switch is off', () => {
    recordPrompt(stateRoot, 's1', null, PROMPT_B, {});
    recordToolEvent('post', { session_id: 's1', tool_name: 'Write', tool_input: { file_path: 'a.ts' } }, stateRoot, { env: {} });
    expect(readJournal(stateRoot, 's1')).toEqual([]);
  });

  it('keeps 20 parallel appends as 20 rows numbered 1 to 20', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, item) => execFileAsync(process.execPath, [
      '--input-type=module', '-e',
      'const m = await import(process.env.JOURNAL_MODULE); m.recordPrompt(process.env.STATE_ROOT, "par", null, "parallel " + process.env.ITEM, { OMC_COMPACT_STATE: "1" });',
    ], { env: { ...process.env, JOURNAL_MODULE, STATE_ROOT: stateRoot, ITEM: String(item) } })));
    const rows = readJournal(stateRoot, 'par');
    expect(rows).toHaveLength(20);
    expect(rows.map((row) => row.seq)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
  });

  it('derives the registry events with the function the registry uses', () => {
    expect(deriveCompactionEvents('post', { tool_name: 'Write', tool_input: { file_path: '/p/a.ts' } }, {})).toEqual([{ t: 'file', v: '/p/a.ts' }]);
  });
});

describe('session journal: the block after a compaction', () => {
  it('keeps the newest request whole, the earlier one as a pointer, and the errors, tasks and edits within 2048 bytes', () => {
    scenario();
    const block = journalBlock(stateRoot, 's1');
    expect(block.startsWith(JOURNAL_HEADER)).toBe(true);
    expect(bytes(block)).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
    expect(block).toContain(PROMPT_B);
    expect(block).toContain('npm test');
    expect(block).toContain('Port the journal');
    expect(block).toContain('foo.ts (3 edits)');
    expect(block).toContain('session_resume(session_id:"s1", seq:1)');
    expect(block).not.toContain(PROMPT_A);
    expect(block).not.toContain(SHA);
  });

  it('drops an open error once the same command succeeds', () => {
    scenario();
    expect(journalBlock(stateRoot, 's1')).toContain('2 tests failed');
    recordToolEvent('post', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm test' } }, stateRoot, { env: ON });
    expect(journalBlock(stateRoot, 's1')).not.toContain('2 tests failed');
  });

  it('renders the same journal to the same bytes every time', () => {
    scenario();
    const first = journalBlock(stateRoot, 's1');
    for (let i = 0; i < 9; i += 1) expect(journalBlock(stateRoot, 's1')).toBe(first);
  });

  it('names the agent in the pointer of a subagent journal, and session_resume reads that row back', () => {
    recordPrompt(stateRoot, 's1', 'a1', PROMPT_A, ON);
    recordPrompt(stateRoot, 's1', 'a1', PROMPT_B, ON);
    expect(journalBlock(stateRoot, 's1', 'a1')).toContain('session_resume(session_id:"s1", agent_id:"a1", seq:1)');
    expect(sessionResume(stateRoot, 's1', 1, 'a1')).toContain('keep the old tests green');
    expect(journalBlock(stateRoot, 's1')).toBe('');
  });

  it('keeps the head of a newest request longer than 640 bytes and points to the whole row', () => {
    const long = `Why does the build fail? ${'filler text '.repeat(60)}TAILMARK`;
    expect(bytes(long)).toBeGreaterThan(640);
    recordPrompt(stateRoot, 's1', null, long, ON);
    const block = journalBlock(stateRoot, 's1');
    expect(block).toContain('Why does the build fail?');
    expect(block).toContain('session_resume(session_id:"s1", seq:1)');
    expect(block).not.toContain('TAILMARK');
    expect(bytes(block)).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
  });

  it('keeps the open tasks and the changed files when 80 short errors are open', () => {
    recordToolEvent('post', {
      session_id: 's1', tool_name: 'TodoWrite', tool_input: { todos: [{ content: 'Port the journal', status: 'in_progress' }] },
    }, stateRoot, { env: ON });
    for (let i = 0; i < 3; i += 1) recordToolEvent('post', { session_id: 's1', tool_name: 'Edit', tool_input: { file_path: 'foo.ts' } }, stateRoot, { env: ON });
    for (let i = 0; i < 80; i += 1) {
      recordToolEvent('failure', { session_id: 's1', tool_name: 'Bash', tool_input: { command: `make s${i}` }, error: `x${i}` }, stateRoot, { env: ON });
    }
    const block = journalBlock(stateRoot, 's1');
    expect(bytes(block)).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
    expect(block).toContain('Open errors:');
    expect(block).toContain('Port the journal');
    expect(block).toContain('foo.ts (3 edits)');
  });

  it('shows nothing of another session in the same directory', () => {
    scenario('s1');
    const before = journalBlock(stateRoot, 's1');
    scenario('s2');
    expect(journalBlock(stateRoot, 's1')).toBe(before);
  });

  it('stays within 2048 bytes for a long session', () => {
    for (let i = 0; i < 300; i += 1) recordPrompt(stateRoot, 'long', null, `request ${i} `.repeat(30), ON);
    for (let i = 0; i < 200; i += 1) {
      recordToolEvent('post', { session_id: 'long', tool_name: 'Edit', tool_input: { file_path: `file-${i}.ts` } }, stateRoot, { env: ON });
    }
    for (let i = 0; i < 50; i += 1) {
      recordToolEvent('failure', { session_id: 'long', tool_name: 'Bash', tool_input: { command: `cmd ${i}` }, error: `failure ${i}` }, stateRoot, { env: ON });
    }
    const block = journalBlock(stateRoot, 'long');
    expect(bytes(block)).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
    expect(block).toContain('request 299');
  });

  it('is empty for a session without rows', () => {
    expect(journalBlock(stateRoot, 'none')).toBe('');
  });
});

describe('session journal: session_resume', () => {
  it('returns the whole masked row for a seq, and the block without one', () => {
    scenario();
    const row = sessionResume(stateRoot, 's1', 1);
    expect(row).toContain('keep the old tests green');
    expect(row).toContain('***');
    expect(row).not.toContain(SHA);
    expect(sessionResume(stateRoot, 's1')).toBe(journalBlock(stateRoot, 's1'));
  });

  it('refuses a session that has no journal', () => {
    expect(() => sessionResume(stateRoot, 'nobody')).toThrow();
  });

  it('is registered only with OMC_COMPACT_STATE=1, in the output category', () => {
    const on = buildAllTools(ON).filter((tool) => tool.name === 'session_resume');
    expect(on.map((tool) => tool.category)).toEqual(['output']);
    expect(buildAllTools({ OMC_COMPACT_STATE: '0' }).map((tool) => tool.name)).not.toContain('session_resume');
  });

  it('answers an unknown session with an error reply', async () => {
    const reply = await sessionResumeTool.handler({ session_id: 'no-such-session' });
    expect(reply.isError).toBe(true);
  });
});

describe('session journal: the hooks', () => {
  let home;
  let project;
  const BASE_ENV = () => {
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of ['OMC_COMPACT_STATE', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT', 'OMC_JEV', 'OMC_JEV_LOG_DIR', 'OMC_TEAM_WORKER']) delete env[key];
    return env;
  };

  beforeEach(() => {
    home = join(root, 'home');
    project = join(root, 'project');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(project, '.git'), { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  });

  // The additionalContext of a SessionStart run, '' when the hook adds nothing.
  function sessionStart(source, extra = {}) {
    const stdout = execFileSync(process.execPath, [SESSION_START], {
      input: JSON.stringify({ session_id: 's1', source, cwd: project }),
      encoding: 'utf-8',
      env: { ...BASE_ENV(), ...extra },
      timeout: 20000,
    });
    return stdout.trim() === '' ? '' : (JSON.parse(stdout)?.hookSpecificOutput?.additionalContext ?? '');
  }

  it('adds the block once after a compaction with the switch on', () => {
    scenario('s1', join(project, '.omc'));
    const context = sessionStart('compact', ON);
    expect(context.split(JOURNAL_HEADER)).toHaveLength(2);
  });

  it('adds no block after a startup, or with the switch off', () => {
    scenario('s1', join(project, '.omc'));
    expect(sessionStart('startup', ON)).not.toContain(JOURNAL_HEADER);
    expect(sessionStart('compact', {})).not.toContain(JOURNAL_HEADER);
  });

  it('adds one work-state block when the Jev registry is on too', () => {
    const jev = { OMC_JEV: 'compaction:active', OMC_JEV_LOG_DIR: join(root, 'jev') };
    scenario('s1', join(project, '.omc'));
    recordCompactionState('post', { session_id: 's1', tool_name: 'Write', tool_input: { file_path: '/p/a.ts' } }, jev);
    const context = sessionStart('compact', { ...ON, ...jev });
    expect(context.split('work state from before the compaction')).toHaveLength(2);
    expect(context).toContain(JOURNAL_HEADER);
  });

  it('the prompt hook writes the prompt, and no row for a scheduled task', () => {
    const runHook = (prompt) => execFileSync(process.execPath, [KEYWORD_DETECTOR], {
      input: JSON.stringify({ prompt, session_id: 'k1', cwd: project }),
      encoding: 'utf-8',
      env: { ...BASE_ENV(), ...ON },
      timeout: 20000,
    });
    runHook(PROMPT_B);
    runHook('<scheduled-task name="nightly">run the check</scheduled-task>');
    const prompts = readJournal(join(project, '.omc'), 'k1').filter((row) => row.t === 'prompt');
    expect(prompts.map((row) => row.text)).toEqual([PROMPT_B]);
    expect(journalPath(join(project, '.omc'), 'k1')).toContain('session-journal');
  });

  // Runs one tool hook with a PostToolUse or PostToolUseFailure input in the project; returns the journal rows (stdout is not read).
  function toolHook(script, payload, extra) {
    execFileSync(process.execPath, [join(REPO, 'scripts', script)], {
      input: JSON.stringify({ session_id: 'h1', cwd: project, ...payload }),
      encoding: 'utf-8',
      env: { ...BASE_ENV(), ...extra },
      timeout: 60000,
    });
    return readJournal(join(project, '.omc'), 'h1');
  }
  const EDIT = { tool_name: 'Edit', tool_input: { file_path: 'foo.ts' }, tool_response: { success: true } };
  const TODOS = { tool_name: 'TodoWrite', tool_input: { todos: [{ content: 'Port the journal', status: 'in_progress' }] }, tool_response: { success: true } };
  const FAILED_TEST = { tool_name: 'Bash', tool_input: { command: 'npm test' }, error: 'exit code 1: 2 tests failed' };

  it('the PostToolUse hook writes the edits and the open tasks, the failure hook the error, with the switch on', () => {
    toolHook('post-tool-verifier.mjs', EDIT, ON);
    toolHook('post-tool-verifier.mjs', TODOS, ON);
    const rows = toolHook('post-tool-use-failure.mjs', FAILED_TEST, ON);
    expect(rows.map((row) => row.t)).toEqual(['file', 'tasks', 'error']);
    expect(rows[0]).toMatchObject({ t: 'file', v: 'foo.ts' });
    expect(rows[1].v).toEqual([{ text: 'Port the journal', status: 'in_progress' }]);
    expect(rows[2]).toMatchObject({ t: 'error', tool: 'Bash' });
    expect(rows[2].text).toContain('2 tests failed');
  });

  it('a user interrupt writes no error row, an ordinary failure one', () => {
    expect(toolHook('post-tool-use-failure.mjs', FAILED_TEST, ON).map((row) => row.t)).toEqual(['error']);
    const rows = toolHook('post-tool-use-failure.mjs', { ...FAILED_TEST, error: '[Request interrupted by user]', is_interrupt: true }, ON);
    expect(rows.map((row) => row.t)).toEqual(['error']);
  });

  it('the tool hooks write one row each with the Jev registry and the journal both on', () => {
    const both = { ...ON, OMC_JEV: 'compaction:active', OMC_JEV_LOG_DIR: join(root, 'jev') };
    toolHook('post-tool-verifier.mjs', EDIT, both);
    expect(toolHook('post-tool-use-failure.mjs', FAILED_TEST, both).map((row) => row.t)).toEqual(['file', 'error']);
  });

  it('adds no block after a compaction when the registry rule does not want the work state', () => {
    const jev = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', OMC_JEV_LOG_DIR: join(root, 'jev') };
    scenario('s1', join(project, '.omc'));
    mkdirSync(join(root, 'jev', 'compaction-spool'), { recursive: true });
    // The hook's file name: <session>--<Date.now()>-<base36>.json (hooks/jev-compaction.mjs); readSpool takes only that shape.
    writeFileSync(join(root, 'jev', 'compaction-spool', `s1--${Date.now()}-k3m9x2q.json`), JSON.stringify({
      event: 'compact', ts: new Date().toISOString(), result: 'jev', agent_id: null, cascade_dropped: 0,
    }));
    expect(sessionStart('compact', { ...ON, ...jev })).not.toContain(JOURNAL_HEADER);
  });

  it('writes no row from either tool hook while the switch is off', () => {
    toolHook('post-tool-verifier.mjs', EDIT, {});
    toolHook('post-tool-verifier.mjs', TODOS, {});
    expect(toolHook('post-tool-use-failure.mjs', FAILED_TEST, {})).toEqual([]);
  });
});
