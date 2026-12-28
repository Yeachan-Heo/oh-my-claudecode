import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { encodeProjectPath } from '../utils/encode-project-path.js';
import { sessionTimelineCommand } from '../cli/commands/session-timeline.js';
import { sessionTurnsCommand } from '../cli/commands/session-turns.js';
import { sessionUsageCommand } from '../cli/commands/session-usage.js';
import { sessionCompareCommand } from '../cli/commands/session-compare.js';
import { sessionExportCommand } from '../cli/commands/session-export.js';
import { readTranscript } from '../../scripts/lib/transcript-reader.mjs';
import { readUsageRows, scanSessionUsage, sumRows } from '../../scripts/lib/usage-ledger.mjs';

// A mode change is faked: a test may run as root, where chmod never fails, so fchmod fails on request.
const fsFault = vi.hoisted(() => ({ fchmod: false }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    fchmodSync: (...args: Parameters<typeof actual.fchmodSync>) => {
      if (fsFault.fchmod) throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' });
      return actual.fchmodSync(...args);
    },
  };
});

const SESSION = 'session-a';
const repoRoot = process.cwd();

type LogFn = (message?: unknown) => void;

interface Logger {
  log: Mock<LogFn>;
  error: Mock<LogFn>;
}

function newLogger(): Logger {
  return { log: vi.fn<LogFn>(), error: vi.fn<LogFn>() };
}

let root: string;
let projectDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-session-commands-'));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.OMC_STATE_DIR = join(root, 'omc-state');
  delete process.env.OMC_PRICING_FILE;
  // A missing file by default, so a developer's own profiles file never reaches these tests.
  process.env.OMC_PROVIDER_PROFILES_FILE = join(root, 'providers.jsonc');
  projectDir = join(root, 'claude', 'projects', encodeProjectPath(repoRoot));
});

afterEach(() => {
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_PRICING_FILE;
  delete process.env.OMC_PROVIDER_PROFILES_FILE;
  // Windows can throw ENOTEMPTY on rmdir while handles linger; retry as the other session suites do.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

type Row = Record<string, unknown>;

function writeJsonl(filePath: string, rows: Array<Row | string>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n', 'utf-8');
}

function prompt(sessionId: string, ts: string, value: string): Row {
  return { type: 'user', sessionId, cwd: repoRoot, timestamp: ts, message: { role: 'user', content: value } };
}

interface AssistantOptions {
  usage?: Record<string, unknown>;
  model?: string;
  isSidechain?: boolean;
}

function assistant(sessionId: string, ts: string, messageId: string, content: unknown[], options: AssistantOptions = {}): Row {
  return {
    type: 'assistant',
    sessionId,
    cwd: repoRoot,
    timestamp: ts,
    isSidechain: options.isSidechain ?? false,
    message: { id: messageId, role: 'assistant', model: options.model ?? 'model-a', content, usage: options.usage },
  };
}

function text(value: string): Record<string, unknown> {
  return { type: 'text', text: value };
}

function toolUse(id: string, name: string, input: Record<string, unknown>): Record<string, unknown> {
  return { type: 'tool_use', id, name, input };
}

function resultRow(sessionId: string, ts: string, toolUseId: string, body: string): Row {
  return {
    type: 'user',
    sessionId,
    cwd: repoRoot,
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: body }] },
  };
}

function compactRow(sessionId: string, ts: string): Row {
  return { type: 'system', subtype: 'compact_boundary', sessionId, cwd: repoRoot, timestamp: ts };
}

function timelineRows(sessionId = SESSION): Row[] {
  return [
    prompt(sessionId, '2026-03-09T10:00:00.000Z', 'first request'),
    assistant(sessionId, '2026-03-09T10:00:01.000Z', 'm1', [toolUse('t1', 'Bash', { command: 'ls' })]),
    resultRow(sessionId, '2026-03-09T10:00:02.000Z', 't1', 'a.ts'),
    assistant(sessionId, '2026-03-09T10:00:03.000Z', 'm2', [toolUse('t2', 'Read', { file_path: 'a.ts' })]),
    compactRow(sessionId, '2026-03-09T10:00:04.000Z'),
    prompt(sessionId, '2026-03-09T10:00:05.000Z', 'second request'),
    assistant(sessionId, '2026-03-09T10:00:06.000Z', 'm3', [toolUse('t3', 'Edit', { file_path: 'a.ts' })]),
    assistant(sessionId, '2026-03-09T10:00:07.000Z', 'm4', [toolUse('t4', 'Agent', { description: 'scan', prompt: 'look' })]),
  ];
}

interface TimelineJson {
  ts: string | null;
  kind: string;
  agent: string | null;
}

describe('omc session timeline', () => {
  it('lists prompts, tool calls, compaction and subagent calls in time order', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), timelineRows());
    const logger = newLogger();

    const code = await sessionTimelineCommand(SESSION, { workingDirectory: repoRoot, json: true }, logger);

    expect(code).toBe(0);
    const events = JSON.parse(String(logger.log.mock.calls[0][0])) as TimelineJson[];
    expect(events).toHaveLength(7);
    expect(events.map((event) => event.kind)).toEqual(['prompt', 'tool', 'tool', 'compaction', 'prompt', 'tool', 'subagent']);
    const times = events.map((event) => event.ts);
    expect(times).toEqual([...times].sort());
  });

  it('skips a malformed line, keeps the other entries and says so in text output', async () => {
    const rows = timelineRows();
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [...rows.slice(0, 2), '{"type": "assistant", broken', ...rows.slice(2)]);

    const logger = newLogger();
    await sessionTimelineCommand(SESSION, { workingDirectory: repoRoot }, logger);
    const output = String(logger.log.mock.calls[0][0]);
    expect(output).toContain('Skipped 1 malformed transcript line');
    expect(output.split('\n').filter((line) => line.includes('[prompt]'))).toHaveLength(2);
  });

  it('adds subagent transcripts by default and leaves them out with subagents: false', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), timelineRows());
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-scan1.jsonl'), [
      {
        type: 'user', isSidechain: true, sessionId: SESSION, cwd: repoRoot,
        timestamp: '2026-03-09T10:00:06.500Z', message: { role: 'user', content: 'look around' },
      },
      assistant(SESSION, '2026-03-09T10:00:06.600Z', 's1', [toolUse('st1', 'Grep', { pattern: 'x' })], { isSidechain: true }),
    ]);

    const withSubagents = newLogger();
    await sessionTimelineCommand(SESSION, { workingDirectory: repoRoot, json: true }, withSubagents);
    const events = JSON.parse(String(withSubagents.log.mock.calls[0][0])) as TimelineJson[];
    expect(events).toHaveLength(9);
    expect(events.filter((event) => event.agent === 'agent-scan1')).toHaveLength(2);

    const withoutSubagents = newLogger();
    await sessionTimelineCommand(SESSION, { workingDirectory: repoRoot, json: true, subagents: false }, withoutSubagents);
    expect(JSON.parse(String(withoutSubagents.log.mock.calls[0][0]))).toHaveLength(7);
  });

  it('keeps one line per tool event: a multi-line command and control characters in its target are flattened', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'write it'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1', [toolUse('t1', 'Bash', { command: "cat <<'EOF' > a.txt\nline one\n\u001b[2Jline two\nEOF" })]),
    ]);
    const logger = newLogger();
    expect(await sessionTimelineCommand(SESSION, { workingDirectory: repoRoot }, logger)).toBe(0);
    const out = String(logger.log.mock.calls[0][0]);
    expect(out).not.toContain('\u001b');
    const toolLines = out.split('\n').filter((line) => line.includes('[tool]'));
    expect(toolLines).toHaveLength(1);
    expect(toolLines[0]).toContain('line two');
  });

  it('orders a subagent event by its time among the session events, not after them', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), timelineRows());
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-early.jsonl'), [
      assistant(SESSION, '2026-03-09T10:00:02.500Z', 'e1', [toolUse('et1', 'Grep', { pattern: 'x' })], { isSidechain: true }),
    ]);
    const logger = newLogger();

    await sessionTimelineCommand(SESSION, { workingDirectory: repoRoot, json: true }, logger);

    const events = JSON.parse(String(logger.log.mock.calls[0][0])) as TimelineJson[];
    expect(events.map((event) => event.kind)).toEqual(['prompt', 'tool', 'tool', 'tool', 'compaction', 'prompt', 'tool', 'subagent']);
  });

  it('exits 1 with session not found for an unknown id', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), timelineRows());
    const logger = newLogger();

    const code = await sessionTimelineCommand('missing-session', { workingDirectory: repoRoot }, logger);

    expect(code).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('session not found: missing-session');
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('rejects an unknown project scope with exit 1', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), timelineRows());
    const logger = newLogger();

    const code = await sessionTimelineCommand(SESSION, { workingDirectory: repoRoot, project: 'some-name' }, logger);

    expect(code).toBe(1);
    expect(logger.error.mock.calls[0][0]).toContain('Unknown project scope');
  });
});

function turnRows(sessionId = SESSION): Row[] {
  return [
    prompt(sessionId, '2026-03-09T10:00:00.000Z', 'one'),
    assistant(sessionId, '2026-03-09T10:00:01.000Z', 'm1', [text('checking'), toolUse('t1', 'Bash', { command: 'ls' })]),
    resultRow(sessionId, '2026-03-09T10:00:02.000Z', 't1', 'a.ts'),
    assistant(sessionId, '2026-03-09T10:00:03.000Z', 'm2', [toolUse('t2', 'Read', { file_path: 'a.ts' })]),
    prompt(sessionId, '2026-03-09T10:00:04.000Z', 'two'),
    assistant(sessionId, '2026-03-09T10:00:05.000Z', 'm3', [toolUse('t3', 'Edit', { file_path: 'a.ts' })]),
    resultRow(sessionId, '2026-03-09T10:00:06.000Z', 't3', 'ok'),
    assistant(sessionId, '2026-03-09T10:00:07.000Z', 'm4', [text('done')]),
  ];
}

interface TurnJson {
  index: number;
  toolCalls: number;
  responseChars: number;
}

describe('omc session turns', () => {
  it('prints one line per user turn with tool calls and response characters', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), turnRows());
    const logger = newLogger();

    const code = await sessionTurnsCommand(SESSION, { workingDirectory: repoRoot, json: true }, logger);

    expect(code).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as { turns: TurnJson[]; subagents: unknown };
    expect(parsed.turns).toEqual([
      expect.objectContaining({ index: 1, toolCalls: 2, responseChars: 8 }),
      expect.objectContaining({ index: 2, toolCalls: 1, responseChars: 4 }),
    ]);
    expect(parsed.subagents).toBeNull();
  });

  it('counts the same turns with a compaction boundary and rewritten rows after it', async () => {
    const rows = turnRows();
    const rewritten = [
      compactRow(SESSION, '2026-03-09T10:00:03.500Z'),
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'one'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1-rewritten', [text('checking'), toolUse('t1', 'Bash', { command: 'ls' })]),
    ];
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [...rows.slice(0, 4), ...rewritten, ...rows.slice(4)]);
    const logger = newLogger();

    await sessionTurnsCommand(SESSION, { workingDirectory: repoRoot, json: true }, logger);

    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as { turns: TurnJson[] };
    expect(parsed.turns.map((turn) => [turn.toolCalls, turn.responseChars])).toEqual([[2, 8], [1, 4]]);
  });

  it('keeps an answer with the same text at another time after a compaction', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'one'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1', [text('Done.')]),
      compactRow(SESSION, '2026-03-09T10:00:02.000Z'),
      prompt(SESSION, '2026-03-09T10:00:03.000Z', 'two'),
      assistant(SESSION, '2026-03-09T10:00:09.000Z', 'm9', [text('Done.')]),
    ]);
    const logger = newLogger();
    await sessionTurnsCommand(SESSION, { workingDirectory: repoRoot, json: true }, logger);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as { turns: TurnJson[] };
    expect(parsed.turns.map((turn) => turn.responseChars)).toEqual([5, 5]);
  });

  it('drops a row replayed after a second compaction when it was written in the segment between the boundaries', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'one'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1', [text('Alpha')]),
      compactRow(SESSION, '2026-03-09T10:00:02.000Z'),
      assistant(SESSION, '2026-03-09T10:00:03.000Z', 'm2', [text('Beta')]),
      compactRow(SESSION, '2026-03-09T10:00:04.000Z'),
      assistant(SESSION, '2026-03-09T10:00:03.000Z', 'm2-again', [text('Beta')]),
    ]);
    const logger = newLogger();
    await sessionTurnsCommand(SESSION, { workingDirectory: repoRoot, json: true }, logger);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as { turns: TurnJson[] };
    // Alpha (5) and Beta (4) once each: the replay after the second boundary adds nothing.
    expect(parsed.turns.map((turn) => turn.responseChars)).toEqual([9]);
  });

  it('exits 1 with session not found for an unknown id', async () => {
    const logger = newLogger();
    expect(await sessionTurnsCommand('missing-session', { workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('session not found: missing-session');
  });
});

const USAGE_A = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 100 };

function attachmentRow(sessionId: string, ts: string, attachment: Record<string, unknown>): Row {
  return { type: 'attachment', sessionId, cwd: repoRoot, timestamp: ts, attachment };
}

function usageRows(sessionId = SESSION): Row[] {
  return [
    prompt(sessionId, '2026-03-09T10:00:00.000Z', 'count tokens'),
    assistant(sessionId, '2026-03-09T10:00:01.000Z', 'msg-1', [toolUse('u1', 'Bash', { command: 'ls' })], { usage: USAGE_A }),
    assistant(sessionId, '2026-03-09T10:00:02.000Z', 'msg-1', [text('listing')], { usage: USAGE_A }),
    assistant(sessionId, '2026-03-09T10:00:03.000Z', 'msg-2', [text('ok')], {
      usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 3 },
    }),
    assistant(sessionId, '2026-03-09T10:00:04.000Z', 'msg-3', [text('switch')], {
      model: 'model-b',
      usage: { input_tokens: 4, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    }),
    assistant(sessionId, '2026-03-09T10:00:05.000Z', 'msg-4', [text('side')], {
      isSidechain: true,
      usage: { input_tokens: 1000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    }),
    assistant(sessionId, '2026-03-09T10:00:06.000Z', 'msg-5', [text('no usage')]),
  ];
}

interface UsageTotalsJson {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

interface UsageJson {
  sessions: Array<{ sessionId: string; models: Record<string, UsageTotalsJson>; subagents: UsageTotalsJson | null }>;
}

interface CostJson {
  models: Record<string, number | null>;
  subagents: Record<string, { tokens: UsageTotalsJson; usd: number | null }>;
  providers: Record<string, string>;
  total: number;
  partial: boolean;
}

// The cost of the first session of a --cost JSON run: null when the session has no usage rows.
function firstCostOf(logger: Logger): CostJson | null {
  return (JSON.parse(String(logger.log.mock.calls[0][0])) as { sessions: Array<{ cost: CostJson | null }> }).sessions[0].cost;
}

// Points OMC_PRICING_FILE at a pricing file of the given prices (model -> rates per million tokens).
function pricingFileOf(prices: Record<string, unknown>): void {
  const file = join(root, 'prices.json');
  writeFileSync(file, JSON.stringify(prices), 'utf-8');
  process.env.OMC_PRICING_FILE = file;
}

// Points OMC_PROVIDER_PROFILES_FILE at a profiles file with the given text.
function profilesFileOf(text: string): void {
  const file = join(root, 'providers.jsonc');
  writeFileSync(file, text, 'utf-8');
  process.env.OMC_PROVIDER_PROFILES_FILE = file;
}

// Everything the command printed, on either stream.
function outputOf(logger: Logger): string {
  return [...logger.log.mock.calls, ...logger.error.mock.calls].map((call) => String(call[0])).join('\n');
}

describe('omc session usage', () => {
  it('sums usage per session and model, counting a repeated message id once', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const logger = newLogger();

    const code = await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true }, logger);

    expect(code).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as UsageJson;
    expect(parsed.sessions[0].sessionId).toBe(SESSION);
    expect(parsed.sessions[0].models['model-a']).toEqual({
      input_tokens: 11, output_tokens: 7, cache_creation_input_tokens: 2, cache_read_input_tokens: 103,
    });
    expect(parsed.sessions[0].models['model-b']).toEqual({
      input_tokens: 4, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    });
  });

  it('adds a subagents position from subagent transcripts and drops it with subagents: false', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-scan1.jsonl'), [
      {
        type: 'assistant', isSidechain: true, sessionId: SESSION, cwd: repoRoot, timestamp: '2026-03-09T10:00:07.000Z',
        message: {
          id: 's1', role: 'assistant', model: 'model-c', content: [text('sub')],
          usage: { input_tokens: 3, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      },
    ]);

    const withSubagents = newLogger();
    await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true }, withSubagents);
    const parsed = JSON.parse(String(withSubagents.log.mock.calls[0][0])) as UsageJson;
    // The sidechain row of the main file (1000) and the subagent file (3) make the subagents position.
    expect(parsed.sessions[0].subagents).toEqual({
      input_tokens: 1003, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    });
    expect(parsed.sessions[0].models['model-a'].input_tokens).toBe(11);

    const withoutSubagents = newLogger();
    await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, subagents: false }, withoutSubagents);
    const plain = JSON.parse(String(withoutSubagents.log.mock.calls[0][0])) as UsageJson;
    expect(plain.sessions[0].subagents).toBeNull();
    expect(plain.sessions[0].models['model-a'].input_tokens).toBe(11);
  });

  it('finds a session that was started in a subdirectory of the project, as search does', async () => {
    const subdir = join(repoRoot, 'scripts');
    writeJsonl(join(root, 'claude', 'projects', encodeProjectPath(subdir), `${SESSION}.jsonl`), usageRows());
    const logger = newLogger();

    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: subdir, json: true }, logger)).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as UsageJson;
    expect(parsed.sessions[0].sessionId).toBe(SESSION);
  });

  it('exits 1 with session not found for an unknown session', async () => {
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: 'missing-session', workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('session not found: missing-session');
  });

  it('lists each session once: subagent and agent-* transcripts are read with their session, not listed as sessions', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-scan1.jsonl'), [
      assistant(SESSION, '2026-03-09T10:00:07.000Z', 's1', [text('sub')], { isSidechain: true, usage: USAGE_A }),
    ]);
    writeJsonl(join(projectDir, 'agent-old.jsonl'), [assistant(SESSION, '2026-03-09T10:00:08.000Z', 'o1', [text('old')], { usage: USAGE_A })]);
    const logger = newLogger();

    expect(await sessionUsageCommand({ workingDirectory: repoRoot, json: true }, logger)).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as UsageJson;
    expect(parsed.sessions.map((session) => session.sessionId)).toEqual([SESSION]);
    expect(await sessionTimelineCommand('agent-scan1', { workingDirectory: repoRoot }, newLogger())).toBe(1);
  });

  it('counts only the rows at or after --since', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, since: '2026-03-09T10:00:04.000Z', workingDirectory: repoRoot, json: true }, logger)).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as UsageJson;
    expect(parsed.sessions[0].models['model-a']?.input_tokens ?? 0).toBe(0);
    expect(parsed.sessions[0].models['model-b'].input_tokens).toBe(4);
  });

  it('drops rows without a readable timestamp from a --since window', async () => {
    const undated = (messageId: string): Row => ({
      type: 'assistant', sessionId: SESSION, cwd: repoRoot, isSidechain: false,
      message: { id: messageId, role: 'assistant', model: 'model-a', content: [text('undated')], usage: USAGE_A },
    });
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      ...usageRows(),
      undated('undated-1'),
      { ...undated('undated-2'), timestamp: null },
      { ...undated('undated-3'), timestamp: '' },
      { ...undated('undated-4'), timestamp: 'not-a-date' },
    ]);
    const logger = newLogger();
    // Every dated row is at or after this time, so the window must give the same model-a total as no --since (11).
    expect(await sessionUsageCommand({ session: SESSION, since: '2026-03-09T10:00:00.000Z', workingDirectory: repoRoot, json: true }, logger)).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as UsageJson;
    expect(parsed.sessions[0].models['model-a'].input_tokens).toBe(11);
    // An epoch-0 window accepts every time that parses. An empty or unparseable time must still be left out,
    // not read as 0 and counted.
    const epochLogger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, since: '1970-01-01T00:00:00.000Z', workingDirectory: repoRoot, json: true }, epochLogger)).toBe(0);
    const epochParsed = JSON.parse(String(epochLogger.log.mock.calls[0][0])) as UsageJson;
    expect(epochParsed.sessions[0].models['model-a'].input_tokens).toBe(11);
  });

  it('reads every project with --project all, and the default scope only the current project', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    // A second project directory with its own session: only --project all may read it.
    const otherProjectDir = join(root, 'claude', 'projects', 'other-project-dir');
    writeJsonl(join(otherProjectDir, 'other-session.jsonl'), usageRows());

    const all = newLogger();
    expect(await sessionUsageCommand({ project: 'all', workingDirectory: repoRoot, json: true }, all)).toBe(0);
    const allIds = (JSON.parse(String(all.log.mock.calls[0][0])) as UsageJson).sessions.map((session) => session.sessionId);
    expect(allIds).toEqual(expect.arrayContaining([SESSION, 'other-session']));

    const current = newLogger();
    expect(await sessionUsageCommand({ workingDirectory: repoRoot, json: true }, current)).toBe(0);
    const currentIds = (JSON.parse(String(current.log.mock.calls[0][0])) as UsageJson).sessions.map((session) => session.sessionId);
    expect(currentIds).toEqual([SESSION]);
  });

  it('rejects an unreadable --since value with exit 1', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, since: 'soon', workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error.mock.calls[0][0]).toContain('Invalid --since');
  });

  it('keeps the last row of a repeated message id, in usage and in compare', async () => {
    const tokensWithOutput = (output: number) => ({ input_tokens: 10, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'count'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'same', [text('draft')], { usage: tokensWithOutput(1) }),
      assistant(SESSION, '2026-03-09T10:00:02.000Z', 'same', [text('final')], { usage: tokensWithOutput(50) }),
    ]);
    writeJsonl(join(projectDir, 'session-b.jsonl'), [prompt('session-b', '2026-03-09T10:00:00.000Z', 'b one')]);

    const usageLogger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true }, usageLogger)).toBe(0);
    const parsed = JSON.parse(String(usageLogger.log.mock.calls[0][0])) as UsageJson;
    expect(parsed.sessions[0].models['model-a'].output_tokens).toBe(50);

    const compareLogger = newLogger();
    expect(await sessionCompareCommand(SESSION, 'session-b', { workingDirectory: repoRoot, json: true }, compareLogger)).toBe(0);
    const rows = (JSON.parse(String(compareLogger.log.mock.calls[0][0])) as { rows: Array<{ metric: string; a: number }> }).rows;
    expect(rows.find((row) => row.metric === 'tokens')?.a).toBe(60);
  });

  it('totals equal scanSessionUsage plus sumRows on the same transcripts', async () => {
    const transcript = join(projectDir, `${SESSION}.jsonl`);
    writeJsonl(transcript, usageRows());
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-scan1.jsonl'), [
      assistant(SESSION, '2026-03-09T10:00:07.000Z', 's1', [text('sub')], {
        isSidechain: true, model: 'model-c', usage: { input_tokens: 3, output_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 4 },
      }),
      assistant(SESSION, '2026-03-09T10:00:08.000Z', 's1', [text('sub again')], {
        isSidechain: true, model: 'model-c', usage: { input_tokens: 3, output_tokens: 9, cache_creation_input_tokens: 2, cache_read_input_tokens: 4 },
      }),
    ]);
    const stateRoot = join(root, 'ledger');
    expect(scanSessionUsage({ stateRoot, key: SESSION, transcriptPath: transcript })).not.toBeNull();
    const ledger = sumRows(readUsageRows(stateRoot, { key: SESSION }));

    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true }, logger)).toBe(0);
    const session = (JSON.parse(String(logger.log.mock.calls[0][0])) as UsageJson).sessions[0];
    const totals = [...Object.values(session.models), ...(session.subagents ? [session.subagents] : [])];
    const sum = (field: keyof UsageTotalsJson): number => totals.reduce((acc, item) => acc + item[field], 0);
    expect(sum('input_tokens')).toBe(ledger.input);
    expect(sum('output_tokens')).toBe(ledger.output);
    expect(sum('cache_creation_input_tokens')).toBe(ledger.cacheCreation);
    expect(sum('cache_read_input_tokens')).toBe(ledger.cacheRead);
  });

  it('prices a cache write by its TTL: the 5-minute part at the 5-minute rate, the rest at the 1-hour rate', async () => {
    pricingFileOf({ 'model-a': { input: 2, output: 10, cacheWrite: 4, cacheWrite5m: 2.5, cacheRead: 0.1 } });
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'cache'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'c1', [text('cached')], {
        usage: {
          input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 1000, cache_read_input_tokens: 2000,
          cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 },
        },
      }),
    ]);
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    // Per million tokens: 1000 input at 2, 500 output at 10, 400 writes at 2.5, 600 writes at 4, 2000 reads at 0.1.
    // (2000 + 5000 + 1000 + 2400 + 200) / 1e6 = 0.0106
    const cost = firstCostOf(logger) as CostJson;
    expect(cost.models['model-a']).toBeCloseTo(0.0106, 12);
    expect(cost.total).toBeCloseTo(0.0106, 12);
    expect(cost.partial).toBe(false);
  });

  it('shows a model without a price as no price, never 0, and marks the total partial', async () => {
    pricingFileOf({ 'model-a': { input: 2, output: 10, cacheWrite: 4, cacheWrite5m: 2.5, cacheRead: 0.1 } });
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    const cost = firstCostOf(logger) as CostJson;
    expect(cost.models['model-b']).toBeNull();
    expect(cost.partial).toBe(true);
    // Main model-a: msg-1 (10 in at 2, 5 out at 10, 2 writes at 4, 100 reads at 0.1) = 88 and msg-2 (1 in, 2 out, 3 reads) = 22.3, per million.
    expect(cost.models['model-a']).toBeCloseTo(0.0001103, 12);
    // The sidechain row (1000 input at 2) is a subagent row of model-a.
    expect(cost.subagents['model-a'].usd).toBeCloseTo(0.002, 12);
    expect(cost.total).toBeCloseTo(0.0021103, 12);

    const textLogger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, cost: true }, textLogger)).toBe(0);
    const out = String(textLogger.log.mock.calls[0][0]);
    expect(out).toContain('model-b: no price');
    expect(out).toContain('partial');
    expect(out).toContain('not a bill');
  });

  it('prices a row without tokens at 0 whatever its model, and it does not make the total partial', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'nothing'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'z1', [text('none')], {
        model: 'model-zero', usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      }),
    ]);
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    const cost = firstCostOf(logger) as CostJson;
    expect(cost.models['model-zero']).toBe(0);
    expect(cost.partial).toBe(false);
    expect(cost.total).toBe(0);
  });

  it('prices each subagent model on its own, with its tokens', async () => {
    pricingFileOf({ 'model-c': { input: 1, output: 5, cacheWrite: 2, cacheRead: 0.1 } });
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [prompt(SESSION, '2026-03-09T10:00:00.000Z', 'subs')]);
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-scan1.jsonl'), [
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'a1', [text('one')], {
        isSidechain: true, model: 'model-c', usage: { input_tokens: 3, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      }),
    ]);
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-scan2.jsonl'), [
      assistant(SESSION, '2026-03-09T10:00:02.000Z', 'a2', [text('two')], {
        isSidechain: true, model: 'model-d', usage: { input_tokens: 4, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      }),
    ]);
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    const cost = firstCostOf(logger) as CostJson;
    // model-c: (3 * 1 + 1 * 5) / 1e6 = 0.000008.
    expect(cost.subagents['model-c']).toEqual({
      tokens: { input_tokens: 3, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      usd: expect.any(Number),
    });
    expect(cost.subagents['model-c'].usd).toBeCloseTo(0.000008, 12);
    expect(cost.subagents['model-d']).toEqual({
      tokens: { input_tokens: 4, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      usd: null,
    });
    expect(cost.partial).toBe(true);
    expect(cost.total).toBeCloseTo(0.000008, 12);
  });

  it('adds no cost or hookChars key to the JSON without --cost, and both with it', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const plain = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true }, plain)).toBe(0);
    const plainSession = (JSON.parse(String(plain.log.mock.calls[0][0])) as { sessions: Array<Record<string, unknown>> }).sessions[0];
    expect(Object.keys(plainSession).sort()).toEqual(['models', 'sessionId', 'subagents']);

    const priced = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, priced)).toBe(0);
    const pricedSession = (JSON.parse(String(priced.log.mock.calls[0][0])) as { sessions: Array<Record<string, unknown>> }).sessions[0];
    expect(Object.keys(pricedSession).sort()).toEqual(['cost', 'hookChars', 'models', 'sessionId', 'subagents']);
  });

  it('gives cost null and says no data for a session without usage rows', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [prompt(SESSION, '2026-03-09T10:00:00.000Z', 'no tokens here')]);
    const json = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, json)).toBe(0);
    expect(firstCostOf(json)).toBeNull();

    const textLogger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, cost: true }, textLogger)).toBe(0);
    expect(String(textLogger.log.mock.calls[0][0])).toContain('cost: no data');
  });

  it('names the provider of a model by the one profile that names its id, a profile with two tiers of one id counting once', async () => {
    profilesFileOf('{"profiles": {"acme": {"models": {"sonnet": {"id": "model-a"}, "opus": {"id": "model-a"}}}}}');
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    expect(firstCostOf(logger)?.providers).toMatchObject({ 'model-a': 'acme', 'model-b': 'unknown' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('names a model ambiguous when two profiles name its id', async () => {
    profilesFileOf('{"profiles": {"acme": {"models": {"sonnet": {"id": "model-a"}}}, "other": {"models": {"opus": {"id": "model-a"}}}}}');
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    expect(firstCostOf(logger)?.providers).toMatchObject({ 'model-a': 'ambiguous' });
  });

  it('names a model no profile names Anthropic when its id starts with claude-, and unknown otherwise', async () => {
    profilesFileOf('{"profiles": {"acme": {"models": {"sonnet": {"id": "model-z"}}}}}');
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'two models'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1', [text('one')], { model: 'claude-fixture-1', usage: USAGE_A }),
      assistant(SESSION, '2026-03-09T10:00:02.000Z', 'm2', [text('two')], { model: 'model-a', usage: USAGE_A }),
    ]);
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    expect(firstCostOf(logger)?.providers).toEqual({ 'claude-fixture-1': 'Anthropic', 'model-a': 'unknown' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('--cost counts hook context once: a hook_success with JSON stdout and empty content adds nothing, and its additional context counts once', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      ...usageRows(),
      attachmentRow(SESSION, '2026-03-09T10:00:07.000Z', { type: 'hook_success', content: '', stdout: '{"hookSpecificOutput":{"additionalContext":"xyz"}}\n' }),
      attachmentRow(SESSION, '2026-03-09T10:00:08.000Z', { type: 'hook_additional_context', content: ['xyz'] }),
    ]);
    const json = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, json)).toBe(0);
    const parsed = JSON.parse(String(json.log.mock.calls[0][0])) as { sessions: Array<{ hookChars: number }> };
    expect(parsed.sessions[0].hookChars).toBe(3);
    const text = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, cost: true }, text)).toBe(0);
    expect(outputOf(text)).toContain('hook context: 3 characters');
  });

  it('--cost counts the content of a hook_success and the strings of a hook_additional_context, and no other attachment', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      ...usageRows(),
      attachmentRow(SESSION, '2026-03-09T10:00:07.000Z', { type: 'hook_success', content: 'abcd', stdout: '{"continue":true}\n' }),
      attachmentRow(SESSION, '2026-03-09T10:00:08.000Z', { type: 'hook_additional_context', content: ['xyz', 'pq'] }),
      attachmentRow(SESSION, '2026-03-09T10:00:09.000Z', { type: 'file', content: 'not hook text' }),
    ]);
    const json = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, json)).toBe(0);
    const parsed = JSON.parse(String(json.log.mock.calls[0][0])) as { sessions: Array<{ hookChars: number }> };
    expect(parsed.sessions[0].hookChars).toBe(9);
  });

  it('readTranscript gives hook entries only with withHooks', async () => {
    const file = join(projectDir, `${SESSION}.jsonl`);
    writeJsonl(file, [
      ...usageRows(),
      attachmentRow(SESSION, '2026-03-09T10:00:07.000Z', { type: 'hook_success', content: 'abcd', stdout: '' }),
    ]);
    const plain = await readTranscript(file);
    expect(plain.entries.some((entry) => entry.kind === 'hook')).toBe(false);
    const hooked = await readTranscript(file, { withHooks: true });
    expect(hooked.entries.filter((entry) => entry.kind === 'hook').map((entry) => entry.chars)).toEqual([4]);
  });

  it('readTranscript counts a hook_additional_context whose content is text blocks or a plain string, as hook-context-dedup reads it', async () => {
    const file = join(projectDir, `${SESSION}.jsonl`);
    writeJsonl(file, [
      ...usageRows(),
      attachmentRow(SESSION, '2026-03-09T10:00:07.000Z', { type: 'hook_additional_context', content: [{ type: 'text', text: 'abcd' }] }),
      attachmentRow(SESSION, '2026-03-09T10:00:08.000Z', { type: 'hook_additional_context', content: 'xyz' }),
    ]);
    const hooked = await readTranscript(file, { withHooks: true });
    expect(hooked.entries.filter((entry) => entry.kind === 'hook').map((entry) => [entry.text, entry.chars])).toEqual([
      ['abcd', 4],
      ['xyz', 3],
    ]);
  });

  it('without --cost the JSON has no hookChars and the text has no hook line; a session with no hook attachment counts 0', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      ...usageRows(),
      attachmentRow(SESSION, '2026-03-09T10:00:07.000Z', { type: 'hook_success', content: 'abcd', stdout: '' }),
    ]);
    const plain = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true }, plain)).toBe(0);
    const parsed = JSON.parse(String(plain.log.mock.calls[0][0])) as { sessions: Array<Record<string, unknown>> };
    expect(parsed.sessions[0]).not.toHaveProperty('hookChars');
    expect(outputOf(plain)).not.toContain('hook context');

    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const none = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, none)).toBe(0);
    const withCost = JSON.parse(String(none.log.mock.calls[0][0])) as { sessions: Array<{ hookChars: number }> };
    expect(withCost.sessions[0].hookChars).toBe(0);
  });

  it('a missing profiles file is no profiles: no warning, and a claude- id is still Anthropic', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'one model'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1', [text('one')], { model: 'claude-fixture-1', usage: USAGE_A }),
    ]);
    const logger = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    expect(firstCostOf(logger)?.providers).toEqual({ 'claude-fixture-1': 'Anthropic' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('an inline key in a valid profiles file reaches neither the output nor an error', async () => {
    const key = 'sk-test-INLINE-KEY-0001';
    profilesFileOf(`{"profiles": {"acme": {"accounts": [{"apiKey": "${key}"}], "apiKey": "${key}", "models": {"sonnet": {"id": "model-a"}}}}}`);
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const json = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, json)).toBe(0);
    expect(firstCostOf(json)?.providers).toMatchObject({ 'model-a': 'acme' });
    const text = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, cost: true }, text)).toBe(0);
    expect(outputOf(json)).not.toContain(key);
    expect(outputOf(text)).not.toContain(key);
    expect(json.error).not.toHaveBeenCalled();
  });

  it('a broken profiles file gives unknown and one warning, and its inline key reaches neither output nor error', async () => {
    const key = 'sk-test-INLINE-KEY-0002';
    // A missing closing brace: JSON.parse fails, and its message would quote the file.
    profilesFileOf(`{"profiles": {"acme": {"apiKey": "${key}", "models": {"sonnet": {"id": "model-a"}}}`);
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    const json = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, json: true, cost: true }, json)).toBe(0);
    expect(firstCostOf(json)?.providers).toEqual({ 'model-a': 'unknown', 'model-b': 'unknown' });
    expect(json.error).toHaveBeenCalledTimes(1);
    expect(json.error).toHaveBeenCalledWith(expect.stringContaining('provider profiles file'));
    expect(outputOf(json)).not.toContain(key);

    const text = newLogger();
    expect(await sessionUsageCommand({ session: SESSION, workingDirectory: repoRoot, cost: true }, text)).toBe(0);
    expect(text.error).toHaveBeenCalledTimes(1);
    expect(outputOf(text)).not.toContain(key);
  });

  it('a profiles path that cannot be read gives unknown for every model and one warning for the whole run', async () => {
    mkdirSync(join(root, 'providers-dir'));
    process.env.OMC_PROVIDER_PROFILES_FILE = join(root, 'providers-dir');
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), usageRows());
    writeJsonl(join(projectDir, 'session-b.jsonl'), [
      prompt('session-b', '2026-03-09T10:00:00.000Z', 'second'),
      assistant('session-b', '2026-03-09T10:00:01.000Z', 'b1', [text('ok')], { usage: USAGE_A }),
    ]);
    const logger = newLogger();
    expect(await sessionUsageCommand({ workingDirectory: repoRoot, json: true, cost: true }, logger)).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as { sessions: Array<{ cost: CostJson }> };
    expect(parsed.sessions.length).toBeGreaterThan(1);
    for (const session of parsed.sessions) {
      for (const provider of Object.values(session.cost.providers)) expect(provider).toBe('unknown');
    }
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('provider profiles file'));
  });
});

describe('omc session compare', () => {
  it('reports the difference in turns, Bash calls and time between two sessions', async () => {
    writeJsonl(join(projectDir, 'session-a.jsonl'), [
      prompt('session-a', '2026-03-09T10:00:00.000Z', 'a one'),
      assistant('session-a', '2026-03-09T10:00:01.000Z', 'a1', [toolUse('a-t1', 'Bash', { command: 'ls' })]),
    ]);
    writeJsonl(join(projectDir, 'session-b.jsonl'), [
      prompt('session-b', '2026-03-09T10:00:00.000Z', 'b one'),
      assistant('session-b', '2026-03-09T10:00:01.000Z', 'b1', [toolUse('b-t1', 'Bash', { command: 'ls' })]),
      assistant('session-b', '2026-03-09T10:00:02.000Z', 'b2', [toolUse('b-t2', 'Bash', { command: 'pwd' })]),
      assistant('session-b', '2026-03-09T10:00:03.000Z', 'b3', [toolUse('b-t3', 'Bash', { command: 'date' })]),
      prompt('session-b', '2026-03-09T10:05:00.000Z', 'b two'),
      assistant('session-b', '2026-03-09T10:05:01.000Z', 'b4', [text('ok')]),
    ]);
    const logger = newLogger();

    const code = await sessionCompareCommand('session-a', 'session-b', { workingDirectory: repoRoot, json: true }, logger);

    expect(code).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as {
      rows: Array<{ metric: string; a: number | null; b: number | null; delta: number | null }>;
    };
    expect(parsed.rows.find((row) => row.metric === 'tool:Bash')).toEqual({ metric: 'tool:Bash', a: 1, b: 3, delta: 2 });
    expect(parsed.rows.find((row) => row.metric === 'turns')).toEqual({ metric: 'turns', a: 1, b: 2, delta: 1 });
  });

  it('measures the duration from parsed timestamps only, so a row with an empty timestamp does not start the span at 1970', async () => {
    writeJsonl(join(projectDir, 'session-a.jsonl'), [
      prompt('session-a', '2026-03-09T10:00:00.000Z', 'a one'),
      assistant('session-a', '2026-03-09T10:01:00.000Z', 'a1', [text('ok')]),
      { type: 'user', sessionId: 'session-a', cwd: repoRoot, timestamp: '', message: { role: 'user', content: 'odd' } },
    ]);
    writeJsonl(join(projectDir, 'session-b.jsonl'), [prompt('session-b', '2026-03-09T10:00:00.000Z', 'b one')]);
    const logger = newLogger();

    expect(await sessionCompareCommand('session-a', 'session-b', { workingDirectory: repoRoot, json: true }, logger)).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as { rows: Array<{ metric: string; a: number }> };
    expect(parsed.rows.find((row) => row.metric === 'duration_seconds')?.a).toBe(60);
  });

  it('tokens include subagent usage only when subagents are read, and the text output shows the tokens row', async () => {
    writeJsonl(join(projectDir, 'session-a.jsonl'), [
      prompt('session-a', '2026-03-09T10:00:00.000Z', 'a one'),
      assistant('session-a', '2026-03-09T10:00:01.000Z', 'a1', [text('ok')], {
        usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      }),
    ]);
    writeJsonl(join(projectDir, 'session-a', 'subagents', 'agent-scan1.jsonl'), [
      assistant('session-a', '2026-03-09T10:00:02.000Z', 's1', [text('sub')], {
        isSidechain: true,
        usage: { input_tokens: 3, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      }),
    ]);
    writeJsonl(join(projectDir, 'session-b.jsonl'), [prompt('session-b', '2026-03-09T10:00:00.000Z', 'b one')]);

    const withSubagents = newLogger();
    expect(await sessionCompareCommand('session-a', 'session-b', { workingDirectory: repoRoot, json: true }, withSubagents)).toBe(0);
    const withRows = (JSON.parse(String(withSubagents.log.mock.calls[0][0])) as { rows: Array<{ metric: string; a: number }> }).rows;
    expect(withRows.find((row) => row.metric === 'tokens')?.a).toBe(19);

    const withoutSubagents = newLogger();
    expect(await sessionCompareCommand('session-a', 'session-b', { workingDirectory: repoRoot, json: true, subagents: false }, withoutSubagents)).toBe(0);
    const plainRows = (JSON.parse(String(withoutSubagents.log.mock.calls[0][0])) as { rows: Array<{ metric: string; a: number }> }).rows;
    expect(plainRows.find((row) => row.metric === 'tokens')?.a).toBe(15);

    const textLogger = newLogger();
    expect(await sessionCompareCommand('session-a', 'session-b', { workingDirectory: repoRoot }, textLogger)).toBe(0);
    expect(String(textLogger.log.mock.calls[0][0])).toMatch(/^tokens\s+19\s+0\s+-19$/m);
  });

  it('exits 1 with session not found when either id is unknown', async () => {
    writeJsonl(join(projectDir, 'session-a.jsonl'), timelineRows('session-a'));
    const logger = newLogger();
    expect(await sessionCompareCommand('session-a', 'missing-session', { workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('session not found: missing-session');
  });
});

function exportRows(sessionId = SESSION): Row[] {
  return [
    prompt(sessionId, '2026-03-09T10:00:00.000Z', 'explain'),
    assistant(sessionId, '2026-03-09T10:00:01.000Z', 'e1', [
      { type: 'thinking', thinking: 'SECRET-THINK', signature: 'sig' },
      text('visible answer'),
      toolUse('e-t1', 'Bash', { command: 'cat big' }),
    ]),
    resultRow(sessionId, '2026-03-09T10:00:02.000Z', 'e-t1', 'x'.repeat(3000)),
    prompt(sessionId, '2026-03-09T10:01:00.000Z', 'second'),
    assistant(sessionId, '2026-03-09T10:01:01.000Z', 'e2', [text('bye')]),
  ];
}

describe('omc session turns and timeline rows', () => {
  it('a background task notification is not a prompt: it opens no turn', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'start'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1', [toolUse('t1', 'Bash', { command: 'ls' })]),
      resultRow(SESSION, '2026-03-09T10:00:02.000Z', 't1', 'a.ts'),
      {
        type: 'user', sessionId: SESSION, cwd: repoRoot, timestamp: '2026-03-09T10:00:03.000Z',
        origin: { kind: 'task-notification' }, message: { role: 'user', content: 'agent finished' },
      },
      assistant(SESSION, '2026-03-09T10:00:04.000Z', 'm2', [toolUse('t2', 'Read', { file_path: 'a.ts' })]),
    ]);
    const logger = newLogger();
    expect(await sessionTurnsCommand(SESSION, { workingDirectory: repoRoot }, logger)).toBe(0);
    const out = String(logger.log.mock.calls[0][0]);
    expect(out).toContain('Turn 1: 2 tool calls');
    expect(out).not.toContain('Turn 2');
  });

  it('an interruption row is not a prompt: it opens no turn, and a prompt that quotes the words stays one', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'start'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1', [toolUse('t1', 'Bash', { command: 'ls' })]),
      { type: 'user', sessionId: SESSION, cwd: repoRoot, timestamp: '2026-03-09T10:00:02.000Z', message: { role: 'user', content: [text('[Request interrupted by user]')] } },
      prompt(SESSION, '2026-03-09T10:00:03.000Z', '[Request interrupted by user for tool use]'),
      assistant(SESSION, '2026-03-09T10:00:04.000Z', 'm2', [toolUse('t2', 'Read', { file_path: 'a.ts' })]),
      prompt(SESSION, '2026-03-09T10:00:05.000Z', "Why did '[Request interrupted by user]' show up in the log?"),
      assistant(SESSION, '2026-03-09T10:00:06.000Z', 'm3', [text('checking')]),
    ]);
    const logger = newLogger();
    expect(await sessionTurnsCommand(SESSION, { workingDirectory: repoRoot }, logger)).toBe(0);
    const out = String(logger.log.mock.calls[0][0]);
    expect(out).toContain('Turn 1: 2 tool calls');
    expect(out).toContain('Turn 2');
    expect(out).not.toContain('Turn 3');
  });
});

describe('omc session export', () => {
  it('writes markdown with one heading per turn, no thinking text and tool results cut at 2000 characters', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const logger = newLogger();

    const code = await sessionExportCommand(SESSION, { workingDirectory: repoRoot }, logger);

    expect(code).toBe(0);
    const markdown = String(logger.log.mock.calls[0][0]);
    expect(markdown.match(/^## Turn /gm)).toHaveLength(2);
    expect(markdown).toContain('visible answer');
    expect(markdown).not.toContain('SECRET-THINK');
    expect(markdown).toContain('x'.repeat(2000));
    expect(markdown).not.toContain('x'.repeat(2001));
  });

  it('keeps full tool results with --full', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const logger = newLogger();

    await sessionExportCommand(SESSION, { workingDirectory: repoRoot, full: true }, logger);

    expect(String(logger.log.mock.calls[0][0])).toContain('x'.repeat(3000));
  });

  it('exports JSON without thinking blocks', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const logger = newLogger();

    await sessionExportCommand(SESSION, { workingDirectory: repoRoot, format: 'json' }, logger);

    const output = String(logger.log.mock.calls[0][0]);
    expect(output).not.toContain('SECRET-THINK');
    expect((JSON.parse(output) as { turns: unknown[] }).turns).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32')('an existing --out file overwritten with --force ends with mode 0600', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const out = join(root, 'existing.md');
    writeFileSync(out, 'previous\n', 'utf-8');
    chmodSync(out, 0o644);
    expect(await sessionExportCommand(SESSION, { workingDirectory: repoRoot, out, force: true }, newLogger())).toBe(0);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(readFileSync(out, 'utf-8')).toContain('## Turn 1');
  });

  it.skipIf(process.platform === 'win32')('writes a new --out file with mode 0600', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const out = join(root, 'private.md');
    expect(await sessionExportCommand(SESSION, { workingDirectory: repoRoot, out }, newLogger())).toBe(0);
    expect(statSync(out).mode & 0o777).toBe(0o600);
  });

  it('a mode that cannot be set leaves an existing --out file untouched and refuses the export', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const out = join(root, 'shared.md');
    writeFileSync(out, 'previous\n', 'utf-8');
    const logger = newLogger();

    fsFault.fchmod = true;
    try {
      expect(await sessionExportCommand(SESSION, { workingDirectory: repoRoot, out, force: true }, logger)).toBe(1);
    } finally {
      fsFault.fchmod = false;
    }
    expect(logger.error.mock.calls[0][0]).toContain('Cannot set mode 0600');
    expect(readFileSync(out, 'utf-8')).toBe('previous\n');
  });

  it('a mode that cannot be set removes the new --out file this export created', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const out = join(root, 'fresh.md');
    const logger = newLogger();

    fsFault.fchmod = true;
    try {
      expect(await sessionExportCommand(SESSION, { workingDirectory: repoRoot, out }, logger)).toBe(1);
    } finally {
      fsFault.fchmod = false;
    }
    expect(logger.error.mock.calls[0][0]).toContain('Cannot set mode 0600');
    expect(existsSync(out)).toBe(false);
  });

  it('refuses to overwrite --out without --force and overwrites with it', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const out = join(root, 'export.md');
    writeFileSync(out, 'previous\n', 'utf-8');
    const logger = newLogger();

    expect(await sessionExportCommand(SESSION, { workingDirectory: repoRoot, out }, logger)).toBe(1);
    expect(logger.error.mock.calls[0][0]).toContain('already exists');
    expect(readFileSync(out, 'utf-8')).toBe('previous\n');

    expect(await sessionExportCommand(SESSION, { workingDirectory: repoRoot, out, force: true }, logger)).toBe(0);
    expect(readFileSync(out, 'utf-8')).toContain('## Turn 1');
  });

  it('keeps each tool call on one line: a multi-line command does not start a markdown heading', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      prompt(SESSION, '2026-03-09T10:00:00.000Z', 'write it'),
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'e1', [toolUse('e-t1', 'Bash', { command: "cat <<'EOF' > a.txt\n## Turn 9\nEOF" })]),
    ]);
    const logger = newLogger();

    await sessionExportCommand(SESSION, { workingDirectory: repoRoot }, logger);

    const markdown = String(logger.log.mock.calls[0][0]);
    expect(markdown.match(/^## Turn /gm)).toHaveLength(1);
    expect(markdown).toContain("- Tool: Bash cat <<'EOF' > a.txt ## Turn 9 EOF");
  });

  it('rejects an unknown format and an unknown id with exit 1', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), exportRows());
    const logger = newLogger();

    expect(await sessionExportCommand(SESSION, { workingDirectory: repoRoot, format: 'xml' }, logger)).toBe(1);
    expect(logger.error.mock.calls[0][0]).toContain('Unknown format');
    expect(await sessionExportCommand('missing-session', { workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('session not found: missing-session');
  });
});

// A session started in a subdirectory of the repository is stored under the encoded subdirectory.
const SUBDIR = resolve(repoRoot, 'src');

function subdirTranscript(sessionId: string, rows: Row[]): void {
  writeJsonl(join(root, 'claude', 'projects', encodeProjectPath(SUBDIR), `${sessionId}.jsonl`), rows);
}

describe('omc session commands from a subdirectory of the repository', () => {
  it('timeline finds a session stored under the subdirectory', async () => {
    subdirTranscript(SESSION, timelineRows());
    const logger = newLogger();

    const code = await sessionTimelineCommand(SESSION, { workingDirectory: SUBDIR, json: true }, logger);

    expect(code).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
    expect(JSON.parse(String(logger.log.mock.calls[0][0]))).toHaveLength(7);
  });

  it('turns finds a session stored under the subdirectory', async () => {
    subdirTranscript(SESSION, turnRows());
    const logger = newLogger();

    const code = await sessionTurnsCommand(SESSION, { workingDirectory: SUBDIR, json: true }, logger);

    expect(code).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
    expect((JSON.parse(String(logger.log.mock.calls[0][0])) as { turns: TurnJson[] }).turns).toHaveLength(2);
  });

  it('usage without --session counts the sessions stored under the subdirectory', async () => {
    subdirTranscript(SESSION, usageRows());
    subdirTranscript('session-b', timelineRows('session-b'));
    const logger = newLogger();

    const code = await sessionUsageCommand({ workingDirectory: SUBDIR, json: true }, logger);

    expect(code).toBe(0);
    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as UsageJson;
    expect(parsed.sessions.map((session) => session.sessionId).sort()).toEqual([SESSION, 'session-b']);
  });

  it('compare finds both sessions stored under the subdirectory', async () => {
    subdirTranscript(SESSION, turnRows());
    subdirTranscript('session-b', turnRows('session-b'));
    const logger = newLogger();

    const code = await sessionCompareCommand(SESSION, 'session-b', { workingDirectory: SUBDIR }, logger);

    expect(code).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('export finds a session stored under the subdirectory', async () => {
    subdirTranscript(SESSION, exportRows());
    const logger = newLogger();

    const code = await sessionExportCommand(SESSION, { workingDirectory: SUBDIR }, logger);

    expect(code).toBe(0);
    expect(logger.error).not.toHaveBeenCalled();
    expect(String(logger.log.mock.calls[0][0])).toContain('## Turn 1');
  });
});

// Rows as Claude Code writes them. A task notification is a user-role row with origin.kind task-notification and
// promptSource system, and its text starts with the system marker; an older form carries only the bare envelope.
function taskNotificationRow(sessionId: string, ts: string): Row {
  return {
    type: 'user',
    sessionId,
    cwd: repoRoot,
    timestamp: ts,
    origin: { kind: 'task-notification', producer: 'session-task' },
    promptSource: 'system',
    message: {
      role: 'user',
      content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>',
    },
  };
}

function bareTaskNotificationRow(sessionId: string, ts: string): Row {
  return {
    type: 'user', sessionId, cwd: repoRoot, timestamp: ts,
    message: { role: 'user', content: '<task-notification>\n<task-id>b2</task-id>\n<status>completed</status>\n</task-notification>' },
  };
}

function interruptionRow(sessionId: string, ts: string): Row {
  return {
    type: 'user', sessionId, cwd: repoRoot, timestamp: ts,
    message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
  };
}

describe('system notices are not user turns', () => {
  function noticeRows(sessionId = SESSION): Row[] {
    return [
      prompt(sessionId, '2026-03-09T10:00:00.000Z', 'one'),
      assistant(sessionId, '2026-03-09T10:00:01.000Z', 'n1', [text('working')]),
      taskNotificationRow(sessionId, '2026-03-09T10:00:02.000Z'),
      interruptionRow(sessionId, '2026-03-09T10:00:03.000Z'),
      assistant(sessionId, '2026-03-09T10:00:04.000Z', 'n2', [text('more')]),
      bareTaskNotificationRow(sessionId, '2026-03-09T10:00:05.000Z'),
      prompt(sessionId, '2026-03-09T10:00:06.000Z', 'two'),
      assistant(sessionId, '2026-03-09T10:00:07.000Z', 'n3', [text('done')]),
    ];
  }

  it('turns counts two turns and keeps the answers of the notices inside the turn they follow', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), noticeRows());
    const logger = newLogger();

    await sessionTurnsCommand(SESSION, { workingDirectory: repoRoot, json: true }, logger);

    const parsed = JSON.parse(String(logger.log.mock.calls[0][0])) as { turns: TurnJson[] };
    expect(parsed.turns.map((turn) => turn.responseChars)).toEqual([11, 4]);
  });

  it('timeline has no prompt event for a notice or an interruption', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), noticeRows());
    const logger = newLogger();

    await sessionTimelineCommand(SESSION, { workingDirectory: repoRoot, json: true }, logger);

    const events = JSON.parse(String(logger.log.mock.calls[0][0])) as TimelineJson[];
    expect(events.filter((event) => event.kind === 'prompt')).toHaveLength(2);
  });

  it('export writes the typed prompts as the user lines and no notice text', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), noticeRows());
    const logger = newLogger();

    await sessionExportCommand(SESSION, { workingDirectory: repoRoot }, logger);

    const markdown = String(logger.log.mock.calls[0][0]);
    expect(markdown.match(/^## Turn /gm)).toHaveLength(2);
    expect(markdown).toContain('User: one');
    expect(markdown).toContain('User: two');
    expect(markdown).not.toContain('task-notification');
    expect(markdown).not.toContain('SYSTEM NOTIFICATION');
    expect(markdown).not.toContain('Request interrupted');
  });
});

describe('transcript reader kinds of system rows', () => {
  const PREFACE = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n';
  const ENVELOPE = '<task-notification>\n<task-id>b3</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>';

  it('a notice with its envelope far from the start is a notification, a typed prompt stays a user line, an interruption stays meta', async () => {
    const file = join(root, 'kinds.jsonl');
    writeJsonl(file, [
      // system header and a long preface, no origin: the envelope is past the first 100 characters
      prompt(SESSION, '2026-03-09T10:00:01.000Z', `${PREFACE}${ENVELOPE}`),
      // origin marks the notice whatever its text
      { ...prompt(SESSION, '2026-03-09T10:00:02.000Z', `${PREFACE}${ENVELOPE}`), origin: { kind: 'task-notification', producer: 'session-task' } },
      // a typed prompt that starts with the interruption marker is the user's text
      { ...prompt(SESSION, '2026-03-09T10:00:03.000Z', '[Request interrupted by user] why do I see this?'), promptSource: 'typed' },
      prompt(SESSION, '2026-03-09T10:00:04.000Z', '[Request interrupted by user for tool use]'),
      // a system header without an envelope is a notice, not a notification
      { ...prompt(SESSION, '2026-03-09T10:00:05.000Z', PREFACE), promptSource: 'system' },
    ]);

    const { entries } = await readTranscript(file);

    expect(entries.map((entry) => entry.kind)).toEqual(['notification', 'notification', 'user', 'meta', 'meta']);
  });
});

describe('transcript reader probe', () => {
  it('--stats counts usage rows, repeated message ids, sidechain rows and compaction rows', () => {
    const file = join(projectDir, `${SESSION}.jsonl`);
    writeJsonl(file, [
      assistant(SESSION, '2026-03-09T10:00:01.000Z', 'm1', [text('a')], { usage: USAGE_A }),
      assistant(SESSION, '2026-03-09T10:00:02.000Z', 'm1', [text('b')], { usage: USAGE_A }),
      assistant(SESSION, '2026-03-09T10:00:03.000Z', 'm2', [text('c')], { isSidechain: true }),
      compactRow(SESSION, '2026-03-09T10:00:04.000Z'),
    ]);

    const output = execFileSync(process.execPath, [resolve(repoRoot, 'scripts/lib/transcript-reader.mjs'), '--stats', file], {
      encoding: 'utf-8',
    });

    expect(JSON.parse(output)).toMatchObject({
      lines: 4, skipped: 0, usageRows: 2, repeatedMessageIds: 1, sidechainRows: 1, compactBoundaries: 1,
      usageKeys: expect.arrayContaining(['input_tokens', 'cache_read_input_tokens']),
    });
  });
});

describe('session history command surface', () => {
  it('lists the session subcommands', async () => {
    // Importing the CLI parses argv unless the skip flag is set at import time.
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../cli/index.js');
    vi.unstubAllEnvs();
    const session = buildProgram().commands.find((command) => command.name() === 'session');
    expect(session?.commands.map((command) => command.name()).sort()).toEqual(
      ['archive', 'archived', 'compare', 'discover', 'export', 'friction', 'grade', 'grades', 'import', 'open', 'prune', 'restore', 'search', 'stuck', 'timeline', 'turns', 'usage']
    );
  });

  it('registers the memory subcommands', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../cli/index.js');
    vi.unstubAllEnvs();
    const memory = buildProgram().commands.find((command) => command.name() === 'memory');
    expect(memory?.commands.map((command) => command.name())).toEqual(expect.arrayContaining(['rebuild', 'view', 'clear', 'skills']));
  });

});
