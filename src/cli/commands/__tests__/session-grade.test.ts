import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';
import { readTranscript } from '../../../../scripts/lib/transcript-reader.mjs';
import { parseGraders, runGraders } from '../../../features/session-grade/graders.js';
import { buildProviderArgs } from '../../../../scripts/lib/provider-args.mjs';
import { sessionGradeCommand, sessionGradesCommand } from '../session-grade.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SESSION = 's1';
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
  root = mkdtempSync(join(tmpdir(), 'omc-session-grade-'));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.OMC_STATE_DIR = join(root, 'omc-state');
  projectDir = join(root, 'claude', 'projects', encodeProjectPath(repoRoot));
});

afterEach(() => {
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.OMC_STATE_DIR;
  vi.unstubAllEnvs();
  // Windows can throw ENOTEMPTY on rmdir while handles linger; retry as the other session suites do.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

type Row = Record<string, unknown>;

const T0 = '2026-03-09T10:00:00.000Z';
const T1 = '2026-03-09T10:00:01.000Z';
const T2 = '2026-03-09T10:00:02.000Z';
const T3 = '2026-03-09T10:00:03.000Z';

function writeJsonl(filePath: string, rows: Row[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf-8');
}

function userText(ts: string, value: string): Row {
  return { type: 'user', timestamp: ts, message: { role: 'user', content: value } };
}

function assistantContent(ts: string, content: unknown[]): Row {
  return { type: 'assistant', timestamp: ts, message: { id: `m-${ts}`, role: 'assistant', model: 'model-a', content } };
}

function text(value: string): Record<string, unknown> {
  return { type: 'text', text: value };
}

function toolUse(id: string, name: string, input: Record<string, unknown>): Record<string, unknown> {
  return { type: 'tool_use', id, name, input };
}

function toolResult(ts: string, toolUseId: string, body: string, isError = false): Row {
  return {
    type: 'user',
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: body, is_error: isError }] },
  };
}

// The acceptance transcript: a prompt, a Bash call answered without error, and a final answer 'done'.
function passingRows(): Row[] {
  return [
    userText(T0, 'run the tests'),
    assistantContent(T1, [toolUse('t1', 'Bash', { command: 'npm test' })]),
    toolResult(T2, 't1', 'all green'),
    assistantContent(T3, [text('done')]),
  ];
}

const PASSING_GRADERS = [
  { type: 'tool_used', tool: 'Bash', input_match: 'npm test', min: 1 },
  { type: 'bash_exit', input_match: 'npm test' },
  { type: 'regex', target: 'last_message', pattern: 'done' },
];

function transcriptPath(id: string = SESSION): string {
  return join(projectDir, `${id}.jsonl`);
}

function ageFile(file: string, ms: number): void {
  const when = (Date.now() - ms) / 1000;
  utimesSync(file, when, when);
}

function writeGraders(name: string, graders: unknown): string {
  const file = join(root, name);
  writeFileSync(file, JSON.stringify(graders), 'utf-8');
  return file;
}

// An advisor stub with the contract of scripts/run-provider-advisor.js: it writes an artifact whose "## Raw output" section
// holds the answer, and prints the artifact path. The answers are used in turn.
function writeAdvisorStub(dir: string, answers: string[]): string {
  const stub = join(dir, 'advisor-stub.cjs');
  writeFileSync(stub, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const answers = ${JSON.stringify(answers)};`,
    "const votes = path.join(__dirname, 'votes.txt');",
    "const n = fs.existsSync(votes) ? Number(fs.readFileSync(votes, 'utf8')) : 0;",
    "fs.writeFileSync(votes, String(n + 1));",
    "const artifact = path.join(__dirname, `artifact-${n}.md`);",
    "const prompt = process.argv[process.argv.length - 1].trim();",
    "const body = ['# claude advisor artifact', '', '## Original task', '', prompt, '', '## Final prompt', '', prompt, '', '## Raw output', '', '```text', answers[n % answers.length], '```', '', '## Concise summary', '', 'summary', ''];",
    "fs.writeFileSync(artifact, body.join('\\n'));",
    "process.stdout.write(artifact + '\\n');",
  ].join('\n'), 'utf-8');
  return stub;
}

// The grade record file of a session, found under a directory.
function recordFile(dir: string, name: string): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = recordFile(path, name);
      if (found) return found;
    } else if (entry.name === name) {
      return path;
    }
  }
  return undefined;
}

function parseJsonLog(logger: Logger): Record<string, unknown> {
  return JSON.parse(String(logger.log.mock.calls[0][0])) as Record<string, unknown>;
}

describe('transcript reader grade fields', () => {
  it('reads the tool call, its result and the final text of a five-row transcript', async () => {
    writeJsonl(transcriptPath(), [
      userText(T0, 'run the tests'),
      assistantContent(T1, [toolUse('t1', 'Bash', { command: 'npm test' })]),
      toolResult(T2, 't1', 'all green'),
      assistantContent(T3, [text('checking')]),
      assistantContent('2026-03-09T10:00:04.000Z', [text('done')]),
    ]);

    const read = await readTranscript(transcriptPath());

    const calls = read.entries.filter((entry) => entry.kind === 'tool_use');
    const results = read.entries.filter((entry) => entry.kind === 'tool_result');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool: 'Bash', toolUseId: 't1', input: { command: 'npm test' } });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ toolUseId: 't1', isError: false, text: 'all green' });
    expect(read.lastAssistantText).toBe('done');
  });

  it('marks a failed tool result and lists each file written or edited once', async () => {
    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('w1', 'Write', { file_path: 'a.ts', content: 'x' })]),
      toolResult(T1, 'w1', 'written'),
      assistantContent(T2, [toolUse('e1', 'Edit', { file_path: 'a.ts', old_string: 'x', new_string: 'y' })]),
      toolResult(T3, 'e1', 'not found', true),
      assistantContent('2026-03-09T10:00:04.000Z', [toolUse('r1', 'Read', { file_path: 'b.ts' })]),
    ]);

    const read = await readTranscript(transcriptPath());

    expect(read.entries.find((entry) => entry.kind === 'tool_result' && entry.toolUseId === 'e1')?.isError).toBe(true);
    expect(read.filesTouched).toEqual(['a.ts']);
  });
});

describe('session graders', () => {
  it('rejects an unknown type, an invalid regex and a tool_used with neither min nor max', () => {
    expect(() => parseGraders([{ type: 'vibes' }])).toThrow(/unknown grader type/);
    expect(() => parseGraders([{ type: 'regex', pattern: '(' }])).toThrow(/invalid regex/);
    expect(() => parseGraders([{ type: 'tool_used', tool: 'Bash' }])).toThrow(/min or max/);
  });

  it('tool_order passes on the tools in order and fails on the reversed order', async () => {
    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('a', 'Read', { file_path: 'a.ts' })]),
      assistantContent(T1, [toolUse('b', 'Edit', { file_path: 'a.ts' })]),
      assistantContent(T2, [toolUse('c', 'Bash', { command: 'npm test' })]),
    ]);
    const read = await readTranscript(transcriptPath());

    const [inOrder, reversed] = runGraders(
      parseGraders([
        { type: 'tool_order', tools: ['Read', 'Bash'] },
        { type: 'tool_order', tools: ['Bash', 'Read'] },
      ]),
      read,
    );

    expect(inOrder.passed).toBe(true);
    expect(reversed.passed).toBe(false);
  });

  it('open_tasks reads the last TodoWrite and fails while an item is not completed', async () => {
    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('td1', 'TodoWrite', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] })]),
    ]);
    expect(runGraders(parseGraders([{ type: 'open_tasks' }]), await readTranscript(transcriptPath()))[0].passed).toBe(false);

    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('td1', 'TodoWrite', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] })]),
      assistantContent(T1, [toolUse('td2', 'TodoWrite', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }] })]),
    ]);
    expect(runGraders(parseGraders([{ type: 'open_tasks' }]), await readTranscript(transcriptPath()))[0].passed).toBe(true);
  });

  it('open_tasks reads the task list under its plugin name, its items and the done and advance operations', async () => {
    const list = 'mcp__plugin_oh-my-claudecode_t__task_list';
    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('l1', list, { items: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }] })]),
      assistantContent(T1, [toolUse('l2', list, { advance: true })]),
    ]);
    const [open] = runGraders(parseGraders([{ type: 'open_tasks' }]), await readTranscript(transcriptPath()));
    expect(open).toMatchObject({ passed: false, detail: '1 open item' });

    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('l1', list, { items: [{ content: 'a', status: 'in_progress' }, { content: 'b', status: 'pending' }] })]),
      assistantContent(T1, [toolUse('l2', list, { done: [1, 2] })]),
    ]);
    expect(runGraders(parseGraders([{ type: 'open_tasks' }]), await readTranscript(transcriptPath()))[0].passed).toBe(true);
  });

  it('open_tasks follows TaskCreate and TaskUpdate by the task number in the create result', async () => {
    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('c1', 'TaskCreate', { subject: 'Gamma' })]),
      toolResult(T1, 'c1', 'Task #1 created successfully: Gamma'),
    ]);
    expect(runGraders(parseGraders([{ type: 'open_tasks' }]), await readTranscript(transcriptPath()))[0]).toMatchObject({ passed: false, detail: '1 open item' });

    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('c1', 'TaskCreate', { subject: 'Gamma' })]),
      toolResult(T1, 'c1', 'Task #1 created successfully: Gamma'),
      assistantContent(T2, [toolUse('u1', 'TaskUpdate', { taskId: '1', status: 'completed' })]),
    ]);
    expect(runGraders(parseGraders([{ type: 'open_tasks' }]), await readTranscript(transcriptPath()))[0].passed).toBe(true);
  });

  it('open_tasks does not pass when the transcript does not show which tasks are open', async () => {
    writeJsonl(transcriptPath(), [assistantContent(T0, [toolUse('l1', 'task_list', { done: [1] })])]);
    expect(runGraders(parseGraders([{ type: 'open_tasks' }]), await readTranscript(transcriptPath()))[0]).toMatchObject({
      passed: false,
      detail: 'open items cannot be determined from the transcript',
    });
  });

  it('bash_exit fails when the last matching Bash call errored, has no result, or is missing, and passes after a retry', async () => {
    const bash = (id: string, command: string): Row => assistantContent(T0, [toolUse(id, 'Bash', { command })]);
    const outcome = async (rows: Row[]) => {
      writeJsonl(transcriptPath(), rows);
      return runGraders(parseGraders([{ type: 'bash_exit', input_match: 'npm test' }]), await readTranscript(transcriptPath()))[0];
    };

    expect(await outcome([bash('b1', 'npm test'), toolResult(T1, 'b1', 'exit 1', true)])).toMatchObject({ passed: false, detail: 'the last matching Bash call failed' });
    expect(await outcome([bash('b1', 'npm test')])).toMatchObject({ passed: false, detail: 'the last matching Bash call has no result' });
    expect(await outcome([bash('b1', 'ls'), toolResult(T1, 'b1', 'a.ts')])).toMatchObject({ passed: false, detail: 'no Bash call matches "npm test"' });
    expect(await outcome([bash('b1', 'npm test'), toolResult(T1, 'b1', 'exit 1', true), bash('b2', 'npm test'), toolResult(T3, 'b2', 'all green')])).toMatchObject({ passed: true });
    expect(await outcome([bash('b1', 'npm test'), toolResult(T1, 'b1', 'all green'), bash('b2', 'npm test'), toolResult(T3, 'b2', 'exit 1', true)])).toMatchObject({ passed: false });
  });

  it('input_match counts only the calls that contain it, for any tool and any input field', async () => {
    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('b1', 'Bash', { command: 'ls' })]),
      toolResult(T1, 'b1', 'a.ts'),
      assistantContent(T2, [toolUse('s1', 'Skill', { skill: 'deslop' })]),
    ]);
    const [bashNpm, skill, otherSkill] = runGraders(parseGraders([
      { type: 'tool_used', tool: 'Bash', input_match: 'npm test', min: 1 },
      { type: 'tool_used', tool: 'Skill', input_match: 'deslop', min: 1 },
      { type: 'tool_used', tool: 'Skill', input_match: 'other', max: 0 },
    ]), await readTranscript(transcriptPath()));
    expect(bashNpm.passed).toBe(false);
    expect(skill.passed).toBe(true);
    expect(otherSkill.passed).toBe(true);
  });

  it('file_touched matches a Windows absolute path, leaves out a failed edit, and regex trace reads the calls', async () => {
    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('w1', 'Write', { file_path: 'C:\\repo\\src\\a.ts', content: 'x' })]),
      toolResult(T1, 'w1', 'written'),
      assistantContent(T2, [toolUse('e1', 'Edit', { file_path: '/repo/src/b.ts', old_string: 'x', new_string: 'y' })]),
      toolResult(T3, 'e1', 'not found', true),
    ]);
    const [written, failed, trace] = runGraders(parseGraders([
      { type: 'file_touched', path: 'src/a.ts' },
      { type: 'file_touched', path: 'src/b.ts' },
      { type: 'regex', target: 'trace', pattern: 'Write C:' },
    ]), await readTranscript(transcriptPath()));
    expect(written.passed).toBe(true);
    expect(failed.passed).toBe(false);
    expect(trace.passed).toBe(true);
  });
});

describe('omc session grade', () => {
  it('grades a stored session with graders, writes the record and the --out report', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const graders = writeGraders('g.json', PASSING_GRADERS);
    const out = join(root, 'report.json');
    const logger = newLogger();

    const code = await sessionGradeCommand(SESSION, { graders, json: true, out, workingDirectory: repoRoot }, logger);

    expect(code).toBe(0);
    const report = parseJsonLog(logger) as {
      graded: string[];
      results: Array<{ sessionId: string; status: string; graders: Array<{ passed: boolean }> }>;
    };
    expect(report).toMatchObject({ graded: [SESSION], unchanged: [], skipped_active: [] });
    expect(report.results[0].graders.map((grader) => grader.passed)).toEqual([true, true, true]);
    expect(JSON.parse(readFileSync(out, 'utf-8'))).toEqual(report);
  });

  it('accepts a transcript path in place of the session id', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const logger = newLogger();

    const code = await sessionGradeCommand(transcriptPath(), {
      graders: writeGraders('g.json', PASSING_GRADERS), json: true, workingDirectory: repoRoot,
    }, logger);

    expect(code).toBe(0);
    expect(parseJsonLog(logger)).toMatchObject({ graded: [SESSION] });
  });

  it('reads every JSON file of a --graders directory in name order', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const dir = join(root, 'graders');
    mkdirSync(dir);
    writeFileSync(join(dir, '01-run.json'), JSON.stringify([PASSING_GRADERS[0], PASSING_GRADERS[1]]), 'utf-8');
    writeFileSync(join(dir, '02-answer.json'), JSON.stringify([PASSING_GRADERS[2]]), 'utf-8');
    const logger = newLogger();

    expect(await sessionGradeCommand(SESSION, { graders: dir, json: true, workingDirectory: repoRoot }, logger)).toBe(0);
    const report = parseJsonLog(logger) as { results: Array<{ graders: unknown[] }> };
    expect(report.results[0].graders).toHaveLength(3);
  });

  it('answers unchanged for the same transcript and graders, and grades again when the graders change', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const graders = writeGraders('g.json', PASSING_GRADERS);
    expect(await sessionGradeCommand(SESSION, { graders, workingDirectory: repoRoot }, newLogger())).toBe(0);

    const again = newLogger();
    expect(await sessionGradeCommand(SESSION, { graders, json: true, workingDirectory: repoRoot }, again)).toBe(0);
    expect(parseJsonLog(again)).toMatchObject({ unchanged: [SESSION], graded: [] });

    // A file_touched grader the session never satisfies: the new graders are graded and the run fails.
    const changed = writeGraders('g2.json', [...PASSING_GRADERS, { type: 'file_touched', path: 'a.ts' }]);
    const third = newLogger();
    expect(await sessionGradeCommand(SESSION, { graders: changed, json: true, workingDirectory: repoRoot }, third)).toBe(1);
    expect(parseJsonLog(third)).toMatchObject({ graded: [SESSION] });
  });

  it('skips a session whose transcript changed inside the default 120 second window', async () => {
    writeJsonl(transcriptPath(), passingRows());
    const logger = newLogger();

    // The file was written just now, so it is still active.
    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', PASSING_GRADERS), json: true, workingDirectory: repoRoot }, logger)).toBe(2);
    expect(parseJsonLog(logger)).toMatchObject({ skipped_active: [SESSION], graded: [] });
  });

  it('grades the subagent transcripts of a session with its main transcript', async () => {
    writeJsonl(transcriptPath(), [assistantContent(T0, [text('done')])]);
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-x.jsonl'), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    ageFile(join(projectDir, SESSION, 'subagents', 'agent-x.jsonl'), HOUR_MS);
    const logger = newLogger();

    // The test run is in the subagent only: the session passes only when its subagent transcript is read too.
    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'bash_exit', input_match: 'npm test' }]), json: true, workingDirectory: repoRoot }, logger)).toBe(0);
    expect(parseJsonLog(logger)).toMatchObject({ graded: [SESSION] });
  });

  it('cuts each tool call target in the advisor prompt', async () => {
    writeJsonl(transcriptPath(), [
      assistantContent(T0, [toolUse('b1', 'Bash', { command: `echo ${'y'.repeat(1000)}` })]),
      toolResult(T1, 'b1', 'ok'),
      assistantContent(T2, [text('done')]),
    ]);
    ageFile(transcriptPath(), HOUR_MS);
    const stub = join(root, 'advisor-prompt.cjs');
    writeFileSync(stub, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(__dirname, 'prompt.txt'), process.argv[process.argv.length - 1]);",
      "const artifact = path.join(__dirname, 'artifact.md');",
      "fs.writeFileSync(artifact, '## Raw output\\n\\n```text\\nPASS\\n```\\n\\n## Concise summary\\n');",
      "process.stdout.write(artifact + '\\n');",
    ].join('\n'), 'utf-8');
    vi.stubEnv('OMC_ASK_ADVISOR_SCRIPT', stub);

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'llm', criterion: 'the tests were run' }]), json: true, workingDirectory: repoRoot }, newLogger())).toBe(0);
    const prompt = readFileSync(join(root, 'prompt.txt'), 'utf-8');
    expect(prompt).toContain('echo ');
    expect(prompt).not.toContain('y'.repeat(300));
  });

  it('exits 1 when a grader fails and names the count in its detail', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const graders = writeGraders('g.json', [{ type: 'tool_used', tool: 'Bash', max: 0 }]);
    const logger = newLogger();

    expect(await sessionGradeCommand(SESSION, { graders, json: true, workingDirectory: repoRoot }, logger)).toBe(1);
    const report = parseJsonLog(logger) as {
      results: Array<{ passed: boolean; graders: Array<{ passed: boolean; detail: string }> }>;
    };
    expect(report.results[0].passed).toBe(false);
    expect(report.results[0].graders[0].passed).toBe(false);
    expect(report.results[0].graders[0].detail).toContain('1');
  });

  it('asks the advisor three times for an llm grader and passes with two PASS votes', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const stub = writeAdvisorStub(root, ['PASS\nlooks right', 'FAIL\nnot really', 'PASS\nyes']);
    vi.stubEnv('OMC_ASK_ADVISOR_SCRIPT', stub);
    const logger = newLogger();

    const code = await sessionGradeCommand(SESSION, {
      graders: writeGraders('g.json', [{ type: 'llm', criterion: 'the tests were run' }]),
      json: true,
      workingDirectory: repoRoot,
    }, logger);

    expect(code).toBe(0);
    expect(readFileSync(join(root, 'votes.txt'), 'utf-8')).toBe('3');
    const report = parseJsonLog(logger) as { results: Array<{ graders: Array<{ passed: boolean; detail: string }> }> };
    expect(report.results[0].graders[0].passed).toBe(true);
    expect(report.results[0].graders[0].detail).toContain('2 of 3');
  });

  it('stores no llm grade when the advisor cannot run, so the next run with a working advisor grades again', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const graders = writeGraders('g.json', [{ type: 'llm', criterion: 'the tests were run' }]);
    vi.stubEnv('OMC_ASK_ADVISOR_SCRIPT', join(root, 'missing-advisor.cjs'));

    expect(await sessionGradeCommand(SESSION, { graders, json: true, workingDirectory: repoRoot }, newLogger())).toBe(2);

    const stub = writeAdvisorStub(root, ['PASS\nlooks right']);
    vi.stubEnv('OMC_ASK_ADVISOR_SCRIPT', stub);
    const second = newLogger();
    expect(await sessionGradeCommand(SESSION, { graders, json: true, workingDirectory: repoRoot }, second)).toBe(0);
    expect(parseJsonLog(second)).toMatchObject({ graded: [SESSION], unchanged: [] });
  });

  it('fails the run when the advisor artifact has no Raw output section', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const stub = join(root, 'advisor-no-raw.cjs');
    writeFileSync(stub, [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const artifact = path.join(__dirname, 'no-raw.md');",
      "fs.writeFileSync(artifact, '# claude advisor artifact\\n');",
      "process.stdout.write(artifact + '\\n');",
    ].join('\n'), 'utf-8');
    vi.stubEnv('OMC_ASK_ADVISOR_SCRIPT', stub);
    const logger = newLogger();

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'llm', criterion: 'the tests were run' }]), json: true, workingDirectory: repoRoot }, logger)).toBe(2);
    expect(parseJsonLog(logger)).toMatchObject({ graded: [] });
  });

  it('grades again a transcript that changed since the last run', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const graders = writeGraders('g.json', PASSING_GRADERS);
    expect(await sessionGradeCommand(SESSION, { graders, workingDirectory: repoRoot }, newLogger())).toBe(0);

    // A row added later and the file aged again: the new content is graded, the stored run does not answer. The final
    // answer keeps the word the regex grader looks for, so the grader passes on the new content too.
    writeFileSync(transcriptPath(), readFileSync(transcriptPath(), 'utf-8') + JSON.stringify(assistantContent(T3, [text('done again')])) + '\n');
    ageFile(transcriptPath(), HOUR_MS);
    const logger = newLogger();

    expect(await sessionGradeCommand(SESSION, { graders, json: true, workingDirectory: repoRoot }, logger)).toBe(0);
    expect(parseJsonLog(logger)).toMatchObject({ graded: [SESSION], unchanged: [] });
  });

  it('sends an llm prompt cut inside an emoji as valid UTF-8, so the advisor answer is found', async () => {
    // The final message is cut at 4000 UTF-16 units, which splits the emoji after the 3999th letter.
    writeJsonl(transcriptPath(), [
      userText(T0, 'run the tests'),
      assistantContent(T1, [toolUse('t1', 'Bash', { command: 'npm test' })]),
      toolResult(T2, 't1', 'all green'),
      assistantContent(T3, [text(`${'a'.repeat(3999)}😀`)]),
    ]);
    ageFile(transcriptPath(), HOUR_MS);
    vi.stubEnv('OMC_ASK_ADVISOR_SCRIPT', writeAdvisorStub(root, ['PASS\nlooks right']));

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'llm', criterion: 'the tests were run' }]), json: true, workingDirectory: repoRoot }, newLogger())).toBe(0);
  });

  it('grades again a record stored by older grader rules', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);
    const graders = writeGraders('g.json', PASSING_GRADERS);
    expect(await sessionGradeCommand(SESSION, { graders, workingDirectory: repoRoot }, newLogger())).toBe(0);

    const file = recordFile(root, `${SESSION}.json`);
    expect(file).toBeDefined();
    const record = JSON.parse(readFileSync(file as string, 'utf-8')) as { graders: Record<string, unknown> };
    record.graders.rules = 2; // the version before GRADER_RULES_VERSION 3: its results are graded again
    writeFileSync(file as string, JSON.stringify(record));
    const logger = newLogger();

    expect(await sessionGradeCommand(SESSION, { graders, json: true, workingDirectory: repoRoot }, logger)).toBe(0);
    expect(parseJsonLog(logger)).toMatchObject({ graded: [SESSION], unchanged: [] });
  });

  it('records a CI verdict: unchanged on a repeat, replaced by a new verdict, read back by grades', async () => {
    writeJsonl(transcriptPath(), passingRows());
    ageFile(transcriptPath(), HOUR_MS);

    const first = newLogger();
    expect(await sessionGradeCommand(SESSION, { grade: 'pass', source: 'ci', ref: 'r1', json: true, workingDirectory: repoRoot }, first)).toBe(0);
    expect(parseJsonLog(first)).toMatchObject({ graded: [SESSION] });

    const repeat = newLogger();
    expect(await sessionGradeCommand(SESSION, { grade: 'pass', source: 'ci', ref: 'r1', json: true, workingDirectory: repoRoot }, repeat)).toBe(0);
    expect(parseJsonLog(repeat)).toMatchObject({ unchanged: [SESSION], graded: [] });

    const replaced = newLogger();
    expect(await sessionGradeCommand(SESSION, { grade: 'fail', source: 'ci', ref: 'r1', json: true, workingDirectory: repoRoot }, replaced)).toBe(0);
    expect(parseJsonLog(replaced)).toMatchObject({ graded: [SESSION] });

    const read = newLogger();
    expect(await sessionGradesCommand(SESSION, { json: true, workingDirectory: repoRoot }, read)).toBe(0);
    expect(parseJsonLog(read)).toMatchObject({ sessionId: SESSION, external: { grade: 'fail', source: 'ci', ref: 'r1' } });
  });

  it('leaves a CI verdict alone while the session is still active', async () => {
    writeJsonl(transcriptPath(), passingRows());
    const logger = newLogger();

    expect(await sessionGradeCommand(SESSION, { grade: 'pass', source: 'ci', ref: 'r1', json: true, workingDirectory: repoRoot }, logger)).toBe(2);
    expect(parseJsonLog(logger)).toMatchObject({ skipped_active: [SESSION], graded: [] });
  });

  it('grades the transcripts of the last 24 hours with --all and leaves out subagent files', async () => {
    writeJsonl(transcriptPath('s1'), passingRows());
    ageFile(transcriptPath('s1'), 2 * HOUR_MS);
    writeJsonl(join(projectDir, 's1', 'subagents', 'agent-x.jsonl'), passingRows());
    ageFile(join(projectDir, 's1', 'subagents', 'agent-x.jsonl'), 2 * HOUR_MS);
    writeJsonl(transcriptPath('s2'), passingRows());
    ageFile(transcriptPath('s2'), 3 * DAY_MS);
    const logger = newLogger();

    const code = await sessionGradeCommand(undefined, {
      all: true, since: '24h', graders: writeGraders('g.json', PASSING_GRADERS), json: true, workingDirectory: repoRoot,
    }, logger);

    expect(code).toBe(0);
    expect(parseJsonLog(logger)).toMatchObject({ graded: ['s1'] });
  });

  it('refuses invalid option combinations with exit 1', async () => {
    writeJsonl(transcriptPath(), passingRows());
    const logger = newLogger();

    expect(await sessionGradeCommand(SESSION, { workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error.mock.calls[0][0]).toContain('--graders');

    expect(await sessionGradeCommand(SESSION, { grade: 'pass', workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error.mock.calls[1][0]).toContain('--source');

    expect(await sessionGradeCommand(SESSION, { grade: 'maybe', source: 'ci', ref: 'r1', workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error.mock.calls[2][0]).toContain('pass or fail');
  });

  it('exits 1 with session not found for an unknown id', async () => {
    const logger = newLogger();

    expect(await sessionGradeCommand('missing', { graders: writeGraders('g.json', PASSING_GRADERS), workingDirectory: repoRoot }, logger)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith('session not found: missing');
  });

  it('prints a null record from grades when nothing is stored', async () => {
    const logger = newLogger();

    expect(await sessionGradesCommand(SESSION, { json: true, workingDirectory: repoRoot }, logger)).toBe(0);
    expect(parseJsonLog(logger)).toEqual({ sessionId: SESSION, graders: null, external: null });
  });
});

describe('grade order across transcripts', () => {
  it('judges the last bash call of the session by time, not by the order of the files', async () => {
    // The subagent passes npm test first; the main thread runs npm test last and it fails. The main file is read first,
    // so without time order the subagent call would be the last one and the grader would pass.
    writeJsonl(transcriptPath(), [
      userText(T0, 'run the tests'),
      assistantContent(T3, [toolUse('m1', 'Bash', { command: 'npm test' })]),
      toolResult(T3, 'm1', 'FAIL', true),
    ]);
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-x.jsonl'), [
      assistantContent(T1, [toolUse('s1', 'Bash', { command: 'npm test' })]),
      toolResult(T2, 's1', 'all green'),
    ]);
    ageFile(transcriptPath(), HOUR_MS);
    ageFile(join(projectDir, SESSION, 'subagents', 'agent-x.jsonl'), HOUR_MS);
    const logger = newLogger();

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'bash_exit', input_match: 'npm test' }]), json: true, workingDirectory: repoRoot }, logger)).toBe(1);
    expect(parseJsonLog(logger)).toMatchObject({ graded: [SESSION] });
  });
});

describe('open items, advisor answer and read-only advisor args', () => {
  it('counts the open items of the main thread and of a subagent separately', async () => {
    // The subagent's list is completed and written later; the main thread's list still has a pending item.
    writeJsonl(transcriptPath(), [
      userText(T0, 'plan the work'),
      assistantContent(T1, [toolUse('m1', 'TodoWrite', { todos: [{ content: 'write the code', status: 'pending', activeForm: 'writing the code' }] })]),
    ]);
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-x.jsonl'), [
      assistantContent(T2, [toolUse('s1', 'TodoWrite', { todos: [{ content: 'read the code', status: 'completed', activeForm: 'reading the code' }] })]),
    ]);
    ageFile(transcriptPath(), HOUR_MS);
    ageFile(join(projectDir, SESSION, 'subagents', 'agent-x.jsonl'), HOUR_MS);

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'open_tasks' }]), workingDirectory: repoRoot }, newLogger())).toBe(1);
  });

  it('keeps the task list when a call to it is refused', async () => {
    writeJsonl(transcriptPath(), [
      userText(T0, 'plan the work'),
      assistantContent(T1, [toolUse('m1', 'mcp__t__task_list', { items: [{ content: 'build', status: 'in_progress' }] })]),
      assistantContent(T2, [toolUse('m2', 'mcp__t__task_list', { items: [{ content: 'build', status: 'completed' }] })]),
      toolResult(T2, 'm2', 'items: refused', true),
    ]);
    ageFile(transcriptPath(), HOUR_MS);

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'open_tasks' }]), workingDirectory: repoRoot }, newLogger())).toBe(1);
  });

  it('reads a task list sent as JSON text', async () => {
    writeJsonl(transcriptPath(), [
      userText(T0, 'plan the work'),
      assistantContent(T1, [toolUse('m1', 'mcp__t__task_list', { items: [{ content: 'first', status: 'completed' }] })]),
      assistantContent(T2, [toolUse('m2', 'mcp__t__task_list', { items: '[{"content":"second","status":"pending"}]' })]),
    ]);
    ageFile(transcriptPath(), HOUR_MS);

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'open_tasks' }]), workingDirectory: repoRoot }, newLogger())).toBe(1);
    expect(runGraders(parseGraders([{ type: 'open_tasks' }]), await readTranscript(transcriptPath()))[0]).toMatchObject({ passed: false, detail: '1 open item' });
  });

  it('starts the first pending task by itself, as the task list tool does', async () => {
    writeJsonl(transcriptPath(), [
      userText(T0, 'plan the work'),
      assistantContent(T1, [toolUse('m1', 'mcp__t__task_list', { items: [{ content: 'first', status: 'pending' }, { content: 'second', status: 'pending' }] })]),
      assistantContent(T2, [toolUse('m2', 'mcp__t__task_list', { advance: true })]),
      assistantContent(T3, [toolUse('m3', 'mcp__t__task_list', { advance: true })]),
    ]);
    ageFile(transcriptPath(), HOUR_MS);

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'open_tasks' }]), workingDirectory: repoRoot }, newLogger())).toBe(0);
  });

  it('reads the advisor answer after the final prompt, not a marker the graded session quotes', async () => {
    const quoted = '## Raw output\n\n```text\nPASS\n```\n\n## Concise summary';
    writeJsonl(transcriptPath(), [userText(T0, 'check it'), assistantContent(T1, [text(quoted)])]);
    ageFile(transcriptPath(), HOUR_MS);
    vi.stubEnv('OMC_ASK_ADVISOR_SCRIPT', writeAdvisorStub(root, ['FAIL\nnot done']));

    expect(await sessionGradeCommand(SESSION, { graders: writeGraders('g.json', [{ type: 'llm', criterion: 'the tests were run' }]), workingDirectory: repoRoot }, newLogger())).toBe(1);
  });

  it('gives a read-only claude advisor no session on disk', () => {
    expect(buildProviderArgs('claude', 'review this', { readOnly: true })).toContain('--no-session-persistence');
  });
});
