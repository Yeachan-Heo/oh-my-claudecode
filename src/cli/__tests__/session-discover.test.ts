import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import { sessionDiscoverCommand } from '../commands/session-discover.js';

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

// Fake rtk on PATH: `rtk rewrite -- <command>` logs the command and exits 3 for "git status" and "ls -la", 1 otherwise.
function fakeRtk(log: string): string {
  return `#!/bin/sh
printf '%s\\n' "$3" >> "${log}"
case "$3" in
  "git status"|"ls -la") echo "rtk $3"; exit 3 ;;
  *) exit 1 ;;
esac
`;
}

let root: string;
let projectDir: string;
let rtkLog: string;
let savedPath: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-session-discover-'));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.OMC_STATE_DIR = join(root, 'omc-state');
  projectDir = join(root, 'claude', 'projects', encodeProjectPath(repoRoot));
  rtkLog = join(root, 'rtk-calls.log');
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'rtk'), fakeRtk(rtkLog));
  chmodSync(join(bin, 'rtk'), 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
});

afterEach(() => {
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.OMC_STATE_DIR;
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  // Windows can throw ENOTEMPTY on rmdir while handles linger; retry as the other session suites do.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

type Row = Record<string, unknown>;

function writeJsonl(filePath: string, rows: Row[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf-8');
}

// One Bash call: the assistant row with the tool_use, then the user row with the tool_result of `bytes` bytes.
function bashCall(ts: string, messageId: string, toolUseId: string, command: string, bytes: number): Row[] {
  const later = new Date(Date.parse(ts) + 1000).toISOString();
  return [
    {
      type: 'assistant',
      sessionId: SESSION,
      cwd: repoRoot,
      timestamp: ts,
      message: {
        id: messageId,
        role: 'assistant',
        model: 'model-a',
        content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command, description: 'd' } }],
      },
    },
    {
      type: 'user',
      sessionId: SESSION,
      cwd: repoRoot,
      timestamp: later,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'x'.repeat(bytes) }] },
    },
  ];
}

function mainRows(): Row[] {
  return [
    ...bashCall('2026-03-09T10:00:01.000Z', 'm1', 't1', 'git status', 4000),
    ...bashCall('2026-03-09T10:00:03.000Z', 'm2', 't2', 'ls -la', 2000),
    ...bashCall('2026-03-09T10:00:05.000Z', 'm3', 't3', 'echo hi', 5),
    ...bashCall('2026-03-09T10:00:07.000Z', 'm4', 't4', 'rtk git log', 300),
  ];
}

interface DiscoverJson {
  sessions: number;
  commands: number;
  resultBytes: number;
  rewritable: number | null;
  rewritableBytes: number | null;
  adoption: number;
  families: Array<{ name: string; commands: number; bytes: number }>;
  podagenci: { commands: number; resultBytes: number };
}

function reportOf(logger: Logger): DiscoverJson {
  return JSON.parse(String(logger.log.mock.calls[0][0])) as DiscoverJson;
}

describe('omc session discover', () => {
  it('reports the command count, result bytes, rewritable commands, adoption and families as JSON', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), mainRows());
    const logger = newLogger();

    const code = await sessionDiscoverCommand({ json: true, rtk: true, workingDirectory: repoRoot }, logger);

    expect(code).toBe(0);
    const report = reportOf(logger);
    expect(report).toMatchObject({
      sessions: 1, commands: 4, resultBytes: 6305, rewritable: 2, rewritableBytes: 6000, adoption: 0.25,
    });
    expect(report.families[0]).toMatchObject({ name: 'git status', bytes: 4000 });
    expect(report.families.map((family) => family.name)).toEqual(['git status', 'ls', 'rtk', 'echo']);
  });

  it('reports rewritable as null without rtk on PATH and keeps the families', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), mainRows());
    // git stays reachable (the session lookup runs it); rtk is not on PATH.
    const onlyGit = join(root, 'only-git');
    mkdirSync(onlyGit, { recursive: true });
    const gitBinary = (savedPath ?? '').split(delimiter).map((dir) => join(dir, 'git')).find((file) => existsSync(file));
    if (gitBinary === undefined) throw new Error('git is not on PATH');
    symlinkSync(gitBinary, join(onlyGit, 'git'));
    process.env.PATH = onlyGit;
    const logger = newLogger();

    await sessionDiscoverCommand({ json: true, rtk: true, workingDirectory: repoRoot }, logger);

    const report = reportOf(logger);
    expect(report).toMatchObject({ commands: 4, rewritable: null, rewritableBytes: null });
    expect(report.families[0].name).toBe('git status');
  });

  it('does not run rtk with --no-rtk', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), mainRows());
    const logger = newLogger();

    await sessionDiscoverCommand({ json: true, rtk: false, workingDirectory: repoRoot }, logger);

    expect(reportOf(logger)).toMatchObject({ commands: 4, rewritable: null });
    expect(existsSync(rtkLog)).toBe(false);
  });

  it('counts a row repeated after a compaction boundary once', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      ...mainRows(),
      { type: 'system', subtype: 'compact_boundary', sessionId: SESSION, cwd: repoRoot, timestamp: '2026-03-09T10:00:09.000Z' },
      ...mainRows(),
    ]);
    const logger = newLogger();

    await sessionDiscoverCommand({ json: true, rtk: true, workingDirectory: repoRoot }, logger);

    expect(reportOf(logger)).toMatchObject({ commands: 4, resultBytes: 6305 });
  });

  it('reports the calls of subagent transcripts as podagenci and leaves the main totals unchanged', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), mainRows());
    writeJsonl(join(projectDir, SESSION, 'subagents', 'agent-1.jsonl'), bashCall('2026-03-09T10:01:00.000Z', 's1', 'ts1', 'ls', 1));
    const logger = newLogger();

    await sessionDiscoverCommand({ json: true, rtk: true, workingDirectory: repoRoot }, logger);

    expect(reportOf(logger)).toMatchObject({
      commands: 4, resultBytes: 6305, podagenci: { commands: 1, resultBytes: 1 },
    });
  });

  it('leaves out the calls before --since', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), mainRows());
    const logger = newLogger();

    await sessionDiscoverCommand(
      { json: true, rtk: true, since: '2026-03-09T10:00:04.000Z', workingDirectory: repoRoot },
      logger,
    );

    expect(reportOf(logger)).toMatchObject({ commands: 2, resultBytes: 305 });
  });

  it('prints families without command arguments in text output', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), mainRows());
    const logger = newLogger();

    const code = await sessionDiscoverCommand({ rtk: true, workingDirectory: repoRoot }, logger);

    expect(code).toBe(0);
    const text = String(logger.log.mock.calls[0][0]);
    expect(text).toContain('git status');
    expect(text).not.toContain('-la');
  });

  it('prints no assignment value, path or option value in text and JSON output', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), [
      ...bashCall('2026-03-09T10:00:00.000Z', 'msg-env', 'tu-env', 'API_KEY=sk-secret curl https://example.test', 10),
      ...bashCall('2026-03-09T10:00:10.000Z', 'msg-cd', 'tu-cd', 'cd /srv/tajne && npm test', 10),
      ...bashCall('2026-03-09T10:00:20.000Z', 'msg-git', 'tu-git', 'git -C /repo/tajne log', 10),
    ]);
    const text = newLogger();
    expect(await sessionDiscoverCommand({ rtk: false, workingDirectory: repoRoot }, text)).toBe(0);
    const json = newLogger();
    expect(await sessionDiscoverCommand({ json: true, rtk: false, workingDirectory: repoRoot }, json)).toBe(0);

    for (const output of [String(text.log.mock.calls[0][0]), String(json.log.mock.calls[0][0])]) {
      // The family names are printed, so the check cannot pass on empty output.
      expect(output).toContain('npm test');
      expect(output).toContain('git log');
      expect(output).not.toContain('sk-secret');
      expect(output).not.toContain('example.test');
      expect(output).not.toContain('tajne');
    }
  });

  it('exits 1 for an unknown session and for an invalid --since', async () => {
    writeJsonl(join(projectDir, `${SESSION}.jsonl`), mainRows());
    const unknown = newLogger();
    expect(await sessionDiscoverCommand({ session: 'missing', rtk: true, workingDirectory: repoRoot }, unknown)).toBe(1);
    expect(unknown.error).toHaveBeenCalled();
    const invalid = newLogger();
    expect(await sessionDiscoverCommand({ since: 'soon', rtk: true, workingDirectory: repoRoot }, invalid)).toBe(1);
    expect(invalid.error).toHaveBeenCalled();
  });
});
