import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const EXPORT = join(REPO, 'skills', 'owner-goals', 'scripts', 'export-owner-prompts.mjs');

const NOW = Date.now();
const MINUTE = 60_000;
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * MINUTE).toISOString();

let root: string;
let claudeDir: string;
let home: string;
let out: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'owner-export-'));
  claudeDir = join(root, 'claude');
  home = join(root, 'home');
  out = join(root, 'out');
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Turn {
  type: 'user' | 'assistant';
  ts: string;
  text: string;
  entrypoint?: string;
  origin?: string | null;
  isSidechain?: boolean;
  isMeta?: boolean;
  messageId?: string;
}

function record(turn: Turn): Record<string, unknown> {
  const content = turn.type === 'user' ? turn.text : [{ type: 'text', text: turn.text }];
  const base: Record<string, unknown> = {
    type: turn.type,
    timestamp: turn.ts,
    sessionId: 'aaaaaaaa-1111-2222-3333-444444444444',
    cwd: '/work/app',
    isSidechain: turn.isSidechain ?? false,
    message: { role: turn.type, id: turn.messageId, content },
  };
  if (turn.type === 'user') {
    base.entrypoint = turn.entrypoint ?? 'cli';
    if (turn.origin !== null) base.origin = { kind: turn.origin ?? 'human' };
    if (turn.isMeta) base.isMeta = true;
  }
  return base;
}

function writeTranscript(name: string, turns: Turn[], folder = 'app'): string {
  const file = join(claudeDir, 'projects', folder, `${name}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, turns.map((turn) => JSON.stringify(record(turn))).join('\n') + '\n');
  return file;
}

function writeRecords(file: string, records: Record<string, unknown>[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, records.map((item) => JSON.stringify(item)).join('\n') + '\n');
}

function runExport(args: string[], options: { allowFailure?: boolean; env?: Record<string, string> } = {}): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [EXPORT, '--out', out, ...args], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: '', ...options.env },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    if (!options.allowFailure) throw err;
    return { status: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const TOKEN = `ghp_${'a'.repeat(36)}`;
const PLAN = 'the plan: rewrite the login parser so the session token is checked first, then run the suite and report the result, and list every file that changed along the way with the reason for each change.';
const LONG_ROLE = `You are the reviewer for this change. ${'Check the diff carefully. '.repeat(20)}`;

function fixtureTurns(): Turn[] {
  return [
    // Assistant text the owner's lowercase prompt repeats: lowercase prompts are kept.
    { type: 'assistant', ts: at(260), text: PLAN, messageId: 'm-1' },
    // Kept: typed by hand, from the CLI, with a secret that must be masked.
    { type: 'user', ts: at(120), text: `Please fix the login bug in the parser module before lunch. The sync token is ${TOKEN}.` },
    { type: 'user', ts: at(250), text: PLAN.charAt(0).toLowerCase() + PLAN.slice(1), origin: 'human' },
    // Not the owner: a subagent, a meta note, an SDK run and a long role assignment.
    { type: 'user', ts: at(110), text: 'Search the repository for every use of the legacy token helper and list the paths.', isSidechain: true },
    { type: 'user', ts: at(105), text: 'Caveat: a meta note the tool wrote for itself, typed by nobody.', isMeta: true },
    { type: 'user', ts: at(100), text: 'Summarize the open pull requests for the release notes draft today.', entrypoint: 'sdk-cli' },
    { type: 'user', ts: at(90), text: LONG_ROLE },
  ];
}

describe('owner-goals export: owner prompts', () => {
  it('keeps the owner prompts, moves the long role-assigned prompt to the excluded file, drops the rest and masks secrets', () => {
    writeTranscript('main', fixtureTurns());

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 2, excluded_agent_written: 1 });
    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    const excluded = readFileSync(join(out, 'excluded-agent-written-prompts.md'), 'utf-8');
    expect(owner.match(/^## /gm)).toHaveLength(2);
    expect(owner).toContain('Please fix the login bug');
    expect(owner).toContain(PLAN.charAt(0).toLowerCase() + PLAN.slice(1));
    expect(owner).not.toContain('a'.repeat(36));
    expect(owner).toContain('ghp_');
    expect(excluded.match(/^## /gm)).toHaveLength(1);
    expect(excluded).toContain('You are the reviewer');
    for (const dropped of ['Search the repository', 'Caveat: a meta note', 'Summarize the open pull requests']) {
      expect(owner).not.toContain(dropped);
      expect(excluded).not.toContain(dropped);
    }
  });

  it('masks a secret before the long prompt is trimmed, so a fragment of it at the cut is not written', () => {
    // The token starts at character 2990: a cut at 3000 would keep 'ghp_' and six of its body characters, too few for the token pattern (ten) to match.
    const BODY = 'Qz9kVm2pLr7tXb4hNc8dJs1fGy6eOa3UiTw5';
    const text = `${'w'.repeat(2989)} ghp_${BODY} and then more words that follow the token.`;
    writeTranscript('main', [{ type: 'user', ts: at(120), text }]);

    runExport(['--days', '31']);

    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('ghp_***');
    expect(owner).not.toContain(BODY.slice(0, 6));
    // Masked first: 2990 + 'ghp_***' (7) + 43 characters after it = 3040, so 40 are trimmed. Trimming first would count 73.
    expect(owner).toContain('[... 40 more characters, mostly pasted material, trimmed]');
  });

  it('leaves out host, command and other-agent records, and a labelled non-human record, while a record with no origin label is kept', () => {
    writeTranscript('main', [
      { type: 'user', ts: at(300), text: '<teammate-message teammate_id="lead">Run the suite now.</teammate-message>', origin: null },
      { type: 'user', ts: at(290), text: '<cross-session-message from="other">Pull the branch.</cross-session-message>', origin: null },
      { type: 'user', ts: at(280), text: 'Another Claude session sent a message: merge the branch now.', origin: null },
      { type: 'user', ts: at(270), text: '[Request interrupted by user]', origin: null },
      { type: 'user', ts: at(260), text: '<local-command-stdout>Goodbye</local-command-stdout>', origin: null },
      { type: 'user', ts: at(250), text: '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>', origin: null },
      { type: 'user', ts: at(240), text: '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the export helper</command-args>', origin: null },
      { type: 'user', ts: at(230), text: '<task-notification>\n<task-id>abc</task-id>\n<status>completed</status>\n</task-notification>', origin: null },
      { type: 'user', ts: at(220), text: 'Stop the export job after the current chunk.', origin: 'task-notification' },
      { type: 'user', ts: at(210), text: 'Keep the export folder out of git as before.', origin: null },
    ]);

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 2 });
    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('Keep the export folder out of git as before.');
    expect(owner).toContain('the export helper');
    for (const dropped of ['Run the suite now', 'Pull the branch', 'merge the branch now', 'Request interrupted', 'Goodbye', '/clear', 'Stop the export job', 'completed']) {
      expect(owner).not.toContain(dropped);
    }
  });

  it('counts a prompt that a forked transcript copies from the first one once', () => {
    const turns = fixtureTurns();
    writeTranscript('main', turns);
    writeTranscript('fork', turns);

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 2, excluded_agent_written: 1 });
  });

  it('keeps an owner prompt that follows a system reminder and drops the desktop app records', () => {
    const prompt = `Please check the nightly report store against the cached copies and list every file that differs. ${'Keep the paths stable. '.repeat(3)}`;
    writeTranscript('reminder', [
      { type: 'user', ts: at(300), text: `<system-reminder>Hook output for this turn.</system-reminder>\n${prompt}` },
      { type: 'user', ts: at(280), text: '<scheduled-task name="nightly">Check the store.</scheduled-task>' },
      { type: 'user', ts: at(260), text: '<side-sessions-event>Done in another session.</side-sessions-event>' },
      { type: 'user', ts: at(240), text: '<ci-monitor-event>Build finished.</ci-monitor-event>' },
    ]);

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 1 });
    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('Please check the nightly report store');
    expect(owner).not.toContain('scheduled-task');
  });

  it('keeps the owner prompts of a Codex session that mixes response items and user_message events', () => {
    const older = `Please compare the two report folders and tell me which files exist only in the cache copy. ${'Keep the originals. '.repeat(4)}`;
    const newer = `Please now move the cache copies into the store and keep a link at every old path. ${'Delete nothing. '.repeat(4)}`;
    writeRecords(join(home, '.codex', 'sessions', '2026', '12', '10', 'rollout-7.jsonl'), [
      { timestamp: at(500), type: 'session_meta', payload: { id: 'c-7', cwd: '/work/proj', source: 'cli', originator: 'codex_tui' } },
      { timestamp: at(400), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: older }] } },
      { timestamp: at(300), type: 'event_msg', payload: { type: 'user_message', message: newer } },
      { timestamp: at(300), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: newer }] } },
    ]);

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 2 });
    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('Please compare the two report folders');
    expect(owner.split('Please now move the cache copies').length - 1).toBe(1);
  });

  it('keeps a long owner prompt that an agent quotes only after it was typed', () => {
    const prompt = `Please review the migration plan for the report store and say which steps are risky before we move the cached files. ${'Keep the old paths as links until the owner confirms the switch. '.repeat(3)}`;
    writeTranscript('quote', [
      { type: 'user', ts: at(300), text: prompt },
      { type: 'assistant', ts: at(200), text: `Reviewing: ${prompt}`, messageId: 'm-3' },
    ]);

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 1, excluded_agent_written: 0 });
  });

  it('excludes a long owner prompt that an agent wrote earlier in a tool input, a subagent transcript, a Codex call or just before the window', () => {
    const DAY_MINUTES = 1440;
    const prompts = {
      tool: `Please audit the cache folder layout for the report store and list every path that still points at the old location. ${'Keep the links working. '.repeat(6)}`,
      subagent: `Please move the subagent logs into the session folder and update the reader so it finds them there. ${'Keep the layout stable. '.repeat(6)}`,
      codex: `Please read the Codex rollouts from the configured home and count the interactive sessions per day for me. ${'Skip exec runs. '.repeat(6)}`,
      window: `Please reconcile the nightly backup with the report store before the export window closes on Friday. ${'Ask before deleting. '.repeat(6)}`,
      kept: `Please keep this long prompt that no agent repeats, because the owner typed it after an echo that was too old. ${'Nothing else. '.repeat(6)}`,
    };
    const assistant = (ts: string, content: unknown[]): Record<string, unknown> => ({
      type: 'assistant',
      timestamp: ts,
      sessionId: 'aaaaaaaa-1111-2222-3333-444444444444',
      cwd: '/work/app',
      isSidechain: false,
      message: { role: 'assistant', content },
    });
    writeRecords(join(claudeDir, 'projects', 'app', 'main.jsonl'), [
      record({ type: 'user', ts: at(300), text: prompts.tool }),
      assistant(at(500), [{ type: 'tool_use', id: 't-1', name: 'Bash', input: { command: `echo ${prompts.tool}` } }]),
      record({ type: 'user', ts: at(DAY_MINUTES * 25), text: prompts.window }),
      // Before the 31-day window, but inside the 9 provenance days before it.
      assistant(at(DAY_MINUTES * 33), [{ type: 'text', text: `Earlier I wrote: ${prompts.window}` }]),
      record({ type: 'user', ts: at(DAY_MINUTES * 25 - 60), text: prompts.kept }),
      // Older than the provenance days, so it cannot be the source.
      assistant(at(DAY_MINUTES * 45), [{ type: 'text', text: prompts.kept }]),
      record({ type: 'user', ts: at(400), text: prompts.subagent }),
    ]);
    writeRecords(join(claudeDir, 'projects', 'app', 'main', 'subagents', 'agent-1.jsonl'), [
      assistant(at(500), [{ type: 'text', text: `Summary: ${prompts.subagent}` }]),
    ]);
    writeRecords(join(home, '.codex', 'sessions', '2026', '12', '10', 'rollout-6.jsonl'), [
      { timestamp: at(300), type: 'session_meta', payload: { id: 'c-6', cwd: '/work/proj', source: 'cli', originator: 'codex_tui' } },
      { timestamp: at(300), type: 'event_msg', payload: { type: 'user_message', message: prompts.codex } },
      { timestamp: at(400), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: prompts.codex }) } },
    ]);

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 1, excluded_agent_written: 4 });
    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('Please keep this long prompt');
    for (const quoted of [prompts.tool, prompts.subagent, prompts.codex, prompts.window]) expect(owner).not.toContain(quoted);
  });

  it('excludes an uppercase prompt that opens with text an agent wrote earlier', () => {
    const agentText = `Here is the summary of the migration plan we agreed on: move every cached report into the new store, keep the old paths as links, and delete nothing until the owner confirms the switch.`;
    writeTranscript('copy', [
      { type: 'assistant', ts: at(400), text: agentText, messageId: 'm-2' },
      { type: 'user', ts: at(390), text: agentText },
    ]);

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 0, excluded_agent_written: 1 });
  });

  it('writes new-owner-prompts.md with only the prompts from the given local minute on, when --since is set', () => {
    writeTranscript('main', fixtureTurns());
    // Between the prompt typed 250 minutes ago and the one typed 120 minutes ago.
    const since = new Date(NOW - 180 * MINUTE);
    const pad = (value: number): string => String(value).padStart(2, '0');
    const minute = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} ${pad(since.getHours())}:${pad(since.getMinutes())}`;

    const summary = JSON.parse(runExport(['--days', '31', '--since', minute]).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 2, new_prompts: 1 });
    const fresh = readFileSync(join(out, 'new-owner-prompts.md'), 'utf-8');
    expect(fresh.match(/^## /gm)).toHaveLength(1);
    expect(fresh).toContain('Please fix the login bug');
    expect(fresh).not.toContain('rewrite the login parser');
  });

  it('keeps the whole --end day, and --days leaves out prompts older than the window', () => {
    const pad = (value: number): string => String(value).padStart(2, '0');
    const dayDate = (daysAgo: number): Date => {
      const now = new Date(NOW);
      return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
    };
    const dayOf = (daysAgo: number): string => {
      const date = dayDate(daysAgo);
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    };
    const localAt = (daysAgo: number, hour: number, minute = 0): string => {
      const date = dayDate(daysAgo);
      return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute).toISOString();
    };
    writeTranscript('main', [
      { type: 'user', ts: localAt(40, 12), text: 'Rewrite the old report generator from the first design notes we wrote.' },
      { type: 'user', ts: localAt(9, 12), text: 'Write the release notes for the export helper before the freeze.' },
      { type: 'user', ts: localAt(6, 12), text: 'Check the nightly export folder for stale prompts before the next run.' },
      { type: 'user', ts: localAt(5, 0, 30), text: 'Update the owner-goals rules after the review of the last batch.' },
      { type: 'user', ts: localAt(4, 12), text: 'Ship the owner-goals export change to the fork once it passes review.' },
    ]);

    const byDays = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;
    expect(byDays).toMatchObject({ owner_prompts: 4 });
    expect(readFileSync(join(out, 'owner-prompts.md'), 'utf-8')).not.toContain('Rewrite the old report');

    const range = JSON.parse(runExport(['--start', dayOf(9), '--end', dayOf(6)]).stdout) as Record<string, unknown>;
    expect(range).toMatchObject({ owner_prompts: 2 });
    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('release notes for the export helper');
    expect(owner).toContain('stale prompts');
    expect(owner).not.toContain('Update the owner-goals rules');
    expect(owner).not.toContain('Ship the owner-goals');

    const oneDay = JSON.parse(runExport(['--start', dayOf(6), '--end', dayOf(6)]).stdout) as Record<string, unknown>;
    expect(oneDay).toMatchObject({ owner_prompts: 1 });
    expect(readFileSync(join(out, 'owner-prompts.md'), 'utf-8')).toContain('stale prompts');
  });

  it('reads the Codex sessions under CODEX_HOME when it is set', () => {
    const codexHome = join(root, 'codex-home');
    const rollout = join(codexHome, 'sessions', '2026', '12', '10', 'rollout-4.jsonl');
    mkdirSync(dirname(rollout), { recursive: true });
    writeFileSync(rollout, [
      JSON.stringify({ timestamp: at(200), type: 'session_meta', payload: { id: 'c-4', cwd: '/work/proj', source: 'cli', originator: 'codex_tui' } }),
      JSON.stringify({
        timestamp: at(30),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Move the cache folder under the Codex home.' }] },
      }),
    ].join('\n') + '\n');

    runExport(['--days', '31'], { env: { CODEX_HOME: codexHome } });

    expect(readFileSync(join(out, 'owner-prompts.md'), 'utf-8')).toContain('Move the cache folder under the Codex home.');
  });

  it('reads Codex interactive sessions and skips non-interactive ones', () => {
    const codexFile = join(home, '.codex', 'sessions', '2026', '12', '10', 'rollout-1.jsonl');
    mkdirSync(dirname(codexFile), { recursive: true });
    const meta = (id: string, originator: string, source: string): string =>
      JSON.stringify({ timestamp: at(200), type: 'session_meta', payload: { id, cwd: '/work/proj', source, originator } });
    const prompt = (text: string): string =>
      JSON.stringify({
        timestamp: at(30),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });
    writeFileSync(codexFile, [meta('c-1', 'codex_tui', 'cli'), prompt('Refactor the export helper so it reads the cache first.')].join('\n') + '\n');
    const execFile = join(home, '.codex', 'sessions', '2026', '12', '10', 'rollout-2.jsonl');
    writeFileSync(execFile, [meta('c-2', 'codex_exec', 'exec'), prompt('Run the nightly report without asking anything.')].join('\n') + '\n');

    runExport(['--days', '31']);

    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('· codex ·');
    expect(owner).toContain('Refactor the export helper');
    expect(owner).not.toContain('Run the nightly report');
  });

  it('reads the owner messages from the user_message events and drops the context items beside them', () => {
    const codexFile = join(home, '.codex', 'sessions', '2026', '12', '10', 'rollout-5.jsonl');
    mkdirSync(dirname(codexFile), { recursive: true });
    const responseUser = (text: string): string =>
      JSON.stringify({ timestamp: at(60), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
    writeFileSync(codexFile, [
      JSON.stringify({ timestamp: at(200), type: 'session_meta', payload: { id: 'c-5', cwd: '/work/proj', source: 'cli', originator: 'codex_tui' } }),
      responseUser('<user_shell_command>\n<command>git status</command>\n</user_shell_command>'),
      responseUser('<skill>\n<name>review</name>\n</skill>'),
      JSON.stringify({ timestamp: at(30), type: 'event_msg', payload: { type: 'user_message', message: 'Tidy the Codex export test so it reads the events.' } }),
      responseUser('Tidy the Codex export test so it reads the events.'),
    ].join('\n') + '\n');

    runExport(['--days', '31']);

    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner.match(/^## /gm)).toHaveLength(1);
    expect(owner).toContain('Tidy the Codex export test so it reads the events.');
    expect(owner).not.toContain('git status');
    expect(owner).not.toContain('<skill>');
  });

  it('keeps a Codex prompt with a picture once, when its response item carries the picture markers beside the typed text', () => {
    const typed = 'Compare this screenshot with the spec and list every field that differs from it, then fix the labels.';
    writeRecords(join(home, '.codex', 'sessions', '2026', '12', '10', 'rollout-8.jsonl'), [
      { timestamp: at(500), type: 'session_meta', payload: { id: 'c-8', cwd: '/work/proj', source: 'cli', originator: 'codex_tui' } },
      { timestamp: at(300), type: 'event_msg', payload: { type: 'user_message', message: typed } },
      {
        timestamp: at(300),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<image name=[Image #1]>' }, { type: 'input_text', text: '</image>' }, { type: 'input_text', text: typed }] },
      },
    ]);

    const summary = JSON.parse(runExport(['--days', '31']).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 1 });
    expect(readFileSync(join(out, 'owner-prompts.md'), 'utf-8').split(typed).length - 1).toBe(1);
  });

  it('reads Codex prompts only from sessions a person starts, whatever the other fields say', () => {
    const dir = join(home, '.codex', 'sessions', '2026', '12', '10');
    mkdirSync(dir, { recursive: true });
    const session = (name: string, payload: Record<string, unknown>, text: string): void => {
      writeFileSync(join(dir, `${name}.jsonl`), [
        JSON.stringify({ timestamp: at(200), type: 'session_meta', payload: { id: name, cwd: '/work/proj', ...payload } }),
        JSON.stringify({ timestamp: at(30), type: 'event_msg', payload: { type: 'user_message', message: text } }),
      ].join('\n') + '\n');
    };
    session('only-originator', { source: 'cli', originator: 'codex_exec' }, 'Prompt from a headless run that names cli as its source.');
    session('only-source', { source: 'exec', originator: 'codex_tui' }, 'Prompt from a session whose source is exec.');
    session('object-source', { source: { subagent: { thread_spawn: { parent_thread_id: 'p-1' } } }, originator: 'codex_tui' }, 'Prompt from a subagent whose source is an object.');
    session('mcp-source', { source: 'mcp', originator: 'codex_tui' }, 'Prompt from an MCP server session that an agent drives.');
    session('interactive', { source: 'vscode', originator: 'codex_tui' }, 'Prompt from the VS Code session the owner types in.');

    runExport(['--days', '31']);

    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner.match(/^## /gm)).toHaveLength(1);
    expect(owner).toContain('the owner types in');
  });

  it('drops Codex injected context such as the AGENTS.md block and the environment block', () => {
    const codexFile = join(home, '.codex', 'sessions', '2026', '12', '10', 'rollout-3.jsonl');
    mkdirSync(dirname(codexFile), { recursive: true });
    const meta = JSON.stringify({ timestamp: at(200), type: 'session_meta', payload: { id: 'c-3', cwd: '/work/proj', source: 'cli', originator: 'codex_tui' } });
    const prompt = (text: string): string =>
      JSON.stringify({
        timestamp: at(30),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });
    writeFileSync(codexFile, [
      meta,
      prompt('# AGENTS.md instructions for /work/proj\n\nFollow the repository rules.'),
      prompt('<environment_context>\n  <cwd>/work/proj</cwd>\n</environment_context>'),
      prompt('Add a retry to the export helper.'),
    ].join('\n') + '\n');

    runExport(['--days', '31']);

    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('Add a retry to the export helper.');
    expect(owner).not.toContain('AGENTS.md instructions');
    expect(owner).not.toContain('environment_context');
  });

  it('reads no transcript of a session that was switched off-record, and keeps the other sessions', () => {
    // The off-record trace of a session is an empty file under <Jev log directory>/off-record-seen/<session id> (scripts/lib/off-record-gate.mjs).
    const jev = join(root, 'jev');
    const OFF = 'aaaaaaaa-1111-2222-3333-444444444444';
    const ON = 'bbbbbbbb-1111-2222-3333-444444444444';
    mkdirSync(join(jev, 'off-record-seen'), { recursive: true });
    writeFileSync(join(jev, 'off-record-seen', OFF), '');
    writeRecords(join(claudeDir, 'projects', 'app', 'off.jsonl'), fixtureTurns().map((turn) => ({ ...record(turn), sessionId: OFF })));
    writeRecords(join(claudeDir, 'projects', 'app', 'on.jsonl'), [
      { ...record({ type: 'user', ts: at(120), text: 'Keep this owner prompt about the export report format.' }), sessionId: ON },
    ]);

    const summary = JSON.parse(runExport(['--days', '31'], { env: { OMC_JEV_LOG_DIR: jev } }).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ owner_prompts: 1, excluded_agent_written: 0 });
    const owner = readFileSync(join(out, 'owner-prompts.md'), 'utf-8');
    expect(owner).toContain('Keep this owner prompt');
    expect(owner).not.toContain('Please fix the login bug');
  });

  it('hardens the executable search on Windows when the script loads', () => {
    const probe = `Object.defineProperty(process, 'platform', { value: 'win32' }); import(${JSON.stringify(pathToFileURL(EXPORT).href)}).then(() => process.stdout.write(String(process.env.NoDefaultCurrentDirectoryInExePath)));`;

    expect(execFileSync(process.execPath, ['-e', probe], { encoding: 'utf-8' })).toBe('1');
  });

  it('runs when the script is started through a symbolic link', () => {
    const link = join(root, 'export-link.mjs');
    symlinkSync(EXPORT, link);
    writeTranscript('main', fixtureTurns());

    const stdout = execFileSync(process.execPath, [link, '--out', out, '--days', '31'], {
      encoding: 'utf-8',
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claudeDir },
    });

    expect(JSON.parse(stdout)).toMatchObject({ owner_prompts: 2 });
    expect(existsSync(join(out, 'owner-prompts.md'))).toBe(true);
  });

  it('adds the output folder to the checkout exclude file when it sits inside a git worktree', () => {
    execFileSync('git', ['init', '-q', join(root, 'repo')]);
    writeTranscript('main', fixtureTurns());
    const repoOut = join(root, 'repo', '.omc', 'owner-goals', 'prompts');

    execFileSync(process.execPath, [EXPORT, '--out', repoOut, '--days', '31'], {
      encoding: 'utf-8',
      env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claudeDir },
    });

    const exclude = readFileSync(join(root, 'repo', '.git', 'info', 'exclude'), 'utf-8');
    expect(exclude).toContain('/.omc/owner-goals/');
    expect(existsSync(join(repoOut, 'owner-prompts.md'))).toBe(true);
  });

  it('lists each file the export writes in the exclude file, and git status shows none of them, when the output folder sits inside a tracked directory', () => {
    execFileSync('git', ['init', '-q', join(root, 'repo')]);
    writeTranscript('main', fixtureTurns());
    const repoOut = join(root, 'repo', 'docs', 'owner');
    const exportInto = (args: string[]) =>
      execFileSync(process.execPath, [EXPORT, '--out', repoOut, '--days', '31', ...args], {
        encoding: 'utf-8',
        env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claudeDir },
      });
    const excludedRows = () => readFileSync(join(root, 'repo', '.git', 'info', 'exclude'), 'utf-8').split('\n').filter((line) => line.startsWith('/docs/'));
    const untracked = () => execFileSync('git', ['-C', join(root, 'repo'), 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf-8' });

    exportInto([]);
    expect(excludedRows()).toEqual(['/docs/owner/owner-prompts.md', '/docs/owner/excluded-agent-written-prompts.md']);
    expect(untracked()).toBe('');

    const since = new Date(NOW - 180 * MINUTE);
    const pad = (value: number): string => String(value).padStart(2, '0');
    exportInto(['--since', `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())} ${pad(since.getHours())}:${pad(since.getMinutes())}`]);
    expect(excludedRows()).toEqual(['/docs/owner/owner-prompts.md', '/docs/owner/excluded-agent-written-prompts.md', '/docs/owner/new-owner-prompts.md']);
    expect(untracked()).toBe('');
    expect(existsSync(join(repoOut, 'new-owner-prompts.md'))).toBe(true);
    expect(readFileSync(join(root, 'repo', '.git', 'info', 'exclude'), 'utf-8')).not.toMatch(/^\/docs\/$/m);
  });

  it('refuses --start without --end, an unknown --since format and an option the export does not have', () => {
    const start = runExport(['--start', '2026-12-01'], { allowFailure: true });
    expect(start.status).toBe(1);
    const since = runExport(['--since', 'yesterday'], { allowFailure: true });
    expect(since.status).toBe(1);
    const entrypoints = runExport(['--entrypoints', 'cli'], { allowFailure: true });
    expect(entrypoints.status).toBe(1);
    expect(existsSync(join(out, 'owner-prompts.md'))).toBe(false);
  });
});
