import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { TeamConfig, WorkerInfo } from '../types.js';
import { claudeTranscriptPath, readWorkerEntries, type WorkerReadResult } from '../worker-read.js';

const TEAM = 'team-a';
const WORKER = 'worker-1';
const ATTEMPT = '0123456789abcdef';
const TS = '2026-12-31T10:00:00.000Z';
const CLAUDE_SESSION = 'claude-s1';
const CODEX_SESSION = 'codex-s1';

function decodeCursor(cursor: string): { offset: number; pending: unknown[] } {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { offset: number; pending: unknown[] };
}

function panelHash(cursor: string): string {
  return (JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { sha: string }).sha;
}

function claudeAnswer(text: string): string {
  return `${JSON.stringify({ type: 'assistant', timestamp: TS, message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`;
}

function claudeTool(command: string): string {
  return `${JSON.stringify({
    type: 'assistant',
    timestamp: TS,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: command, name: 'Bash', input: { command } }] },
  })}\n`;
}

function codexMessage(role: 'user' | 'assistant', text: string): string {
  const type = role === 'user' ? 'input_text' : 'output_text';
  return `${JSON.stringify({ type: 'response_item', timestamp: TS, payload: { type: 'message', role, content: [{ type, text }] } })}\n`;
}

function codexEvent(type: 'user_message' | 'agent_message', message: string): string {
  return `${JSON.stringify({ type: 'event_msg', timestamp: TS, payload: { type, message } })}\n`;
}

describe('worker read', () => {
  let root: string;
  let cwd: string;
  let home: string;
  let claudeDir: string;
  let workerDir: string;
  let config: TeamConfig;
  let savedHome: string | undefined;
  let savedClaudeConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'worker-read-'));
    cwd = join(root, 'leader');
    home = join(root, 'home');
    claudeDir = join(root, 'claude');
    for (const dir of [cwd, home, claudeDir]) mkdirSync(dir);
    savedHome = process.env.HOME;
    savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = home;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    config = { name: TEAM } as TeamConfig;
    workerDir = absPath(cwd, TeamPaths.workerDir(TEAM, WORKER));
    mkdirSync(workerDir, { recursive: true });
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
    rmSync(root, { recursive: true, force: true });
  });

  function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
    return {
      name: WORKER,
      index: 1,
      role: 'executor',
      assigned_tasks: [],
      worker_cli: 'claude',
      launch_attempt_id: ATTEMPT,
      working_dir: cwd,
      ...overrides,
    };
  }

  function recordConversation(
    provider: 'claude' | 'codex',
    sessionId: string,
    transcriptPath: string | null,
    launchAttemptId: string = ATTEMPT,
  ): void {
    writeFileSync(join(workerDir, 'provider-session.json'), JSON.stringify({
      schema_version: 1,
      provider,
      session_id: sessionId,
      transcript_path: transcriptPath,
      cwd,
      launch_attempt_id: launchAttemptId,
      host_pid: null,
      source: 'hook',
      recorded_at: TS,
    }));
  }

  function transcript(name: string, content: string): string {
    const path = join(root, name);
    writeFileSync(path, content);
    return path;
  }

  /** A Codex rollout under the Codex home that a worker without CODEX_HOME reads (`<HOME>/.codex`). */
  function rollout(sessionId: string, content: string): string {
    const dir = join(home, '.codex', 'sessions', '2026', '12', '31');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `rollout-2026-12-31T04-00-00-${sessionId}.jsonl`);
    writeFileSync(path, content);
    return path;
  }

  function texts(result: WorkerReadResult): string[] {
    return result.entries.map((entry) => entry.text);
  }

  describe('Claude transcript', () => {
    it('gives the last entries, then only the entries added after the cursor', async () => {
      const path = transcript('claude.jsonl', claudeAnswer('one') + claudeAnswer('two') + claudeAnswer('three'));
      recordConversation('claude', CLAUDE_SESSION, path);

      const first = await readWorkerEntries({ config, cwd, worker: worker(), limit: 2 });
      expect(first.source).toBe('claude');
      expect(texts(first)).toEqual(['two', 'three']);
      expect(first.restarted).toBe(false);

      appendFileSync(path, claudeAnswer('four'));
      const next = await readWorkerEntries({ config, cwd, worker: worker(), cursor: first.cursor, limit: 2 });
      expect(texts(next)).toEqual(['four']);
      expect(next.more).toBe(false);
    });

    it('shows a skipped marker for a last record longer than 2 MiB, read without a cursor', async () => {
      const content = claudeAnswer('one') + `${'x'.repeat(2 * 1024 * 1024 + 10)}\n`;
      recordConversation('claude', CLAUDE_SESSION, transcript('claude.jsonl', content));
      const result = await readWorkerEntries({ config, cwd, worker: worker() });
      expect(texts(result)).toEqual(['(record larger than 2 MiB skipped)']);
      expect(decodeCursor(result.cursor).offset).toBe(Buffer.byteLength(content));
    });

    it('reads the last entries of a transcript longer than the 2 MiB window', async () => {
      const filler = claudeAnswer('x'.repeat(1000));
      recordConversation('claude', CLAUDE_SESSION, transcript('claude.jsonl', `${filler.repeat(3000)}${claudeAnswer('last')}`));
      const result = await readWorkerEntries({ config, cwd, worker: worker(), limit: 3 });
      expect(texts(result)).toEqual(['x'.repeat(1000), 'x'.repeat(1000), 'last']);
      expect(result.more).toBe(false);
    });

    it('reads the conversation a parked worker was parked with, though the record names a newer launch', async () => {
      const path = transcript('claude.jsonl', claudeAnswer('parked answer'));
      recordConversation('claude', 'claude-s2', transcript('newer.jsonl', claudeAnswer('newer')), 'fedcba9876543210');
      const parked = worker({
        parked: {
          pane_id: '%3',
          reason: 'sleep',
          interrupted: false,
          parked_at: TS,
          conversation: { provider: 'claude', session_id: CLAUDE_SESSION, transcript_path: path },
        },
      });
      const result = await readWorkerEntries({ config, cwd, worker: parked });
      expect(result.source).toBe('claude');
      expect(result.session_id).toBe(CLAUDE_SESSION);
      expect(texts(result)).toEqual(['parked answer']);
    });

    it('reads the recorded conversation of a parked worker that was parked with none', async () => {
      const path = transcript('claude.jsonl', claudeAnswer('recorded answer'));
      recordConversation('claude', CLAUDE_SESSION, path);
      const parked = worker({
        parked: { pane_id: '%3', reason: 'sleep', interrupted: false, parked_at: TS, conversation: null },
      });
      const result = await readWorkerEntries({ config, cwd, worker: parked });
      expect(result.source).toBe('claude');
      expect(result.session_id).toBe(CLAUDE_SESSION);
      expect(texts(result)).toEqual(['recorded answer']);
    });

    it('leaves a line that is still being written for the next read', async () => {
      const path = transcript('claude.jsonl', claudeAnswer('one'));
      recordConversation('claude', CLAUDE_SESSION, path);
      const first = await readWorkerEntries({ config, cwd, worker: worker() });

      const line = claudeAnswer('two');
      appendFileSync(path, line.slice(0, 25));
      const partial = await readWorkerEntries({ config, cwd, worker: worker(), cursor: first.cursor });
      expect(partial.entries).toEqual([]);
      expect(decodeCursor(partial.cursor).offset).toBe(decodeCursor(first.cursor).offset);

      appendFileSync(path, line.slice(25));
      const done = await readWorkerEntries({ config, cwd, worker: worker(), cursor: partial.cursor });
      expect(texts(done)).toEqual(['two']);
    });

    it('reads a line with Polish characters by its byte offset', async () => {
      const path = transcript('claude.jsonl', claudeAnswer('zażółć gęślą jaźń'));
      recordConversation('claude', CLAUDE_SESSION, path);
      const first = await readWorkerEntries({ config, cwd, worker: worker() });
      expect(decodeCursor(first.cursor).offset).toBe(readFileSync(path).length);

      appendFileSync(path, claudeAnswer('żółw'));
      const next = await readWorkerEntries({ config, cwd, worker: worker(), cursor: first.cursor });
      expect(texts(next)).toEqual(['żółw']);
    });

    it('shows one more entry when the limit cuts a forward read, and says more follow', async () => {
      const path = transcript('claude.jsonl', claudeAnswer('one'));
      recordConversation('claude', CLAUDE_SESSION, path);
      const first = await readWorkerEntries({ config, cwd, worker: worker() });

      appendFileSync(path, claudeAnswer('two') + claudeAnswer('three'));
      const cut = await readWorkerEntries({ config, cwd, worker: worker(), cursor: first.cursor, limit: 1 });
      expect(texts(cut)).toEqual(['two']);
      expect(cut.more).toBe(true);

      const rest = await readWorkerEntries({ config, cwd, worker: worker(), cursor: cut.cursor, limit: 1 });
      expect(texts(rest)).toEqual(['three']);
      expect(rest.more).toBe(false);
    });

    it('restarts from the tail when the recorded conversation is another session', async () => {
      const oldPath = transcript('old.jsonl', claudeAnswer('old'));
      recordConversation('claude', CLAUDE_SESSION, oldPath);
      const first = await readWorkerEntries({ config, cwd, worker: worker() });

      const newPath = transcript('new.jsonl', claudeAnswer('fresh'));
      recordConversation('claude', 'claude-s2', newPath);
      const next = await readWorkerEntries({ config, cwd, worker: worker(), cursor: first.cursor });
      expect(next.restarted).toBe(true);
      expect(next.session_id).toBe('claude-s2');
      expect(texts(next)).toEqual(['fresh']);
    });

    it('maps a tool call to its tool and target, and keeps the answer before a long run of tools', async () => {
      const path = transcript('claude.jsonl', claudeTool('npm test'));
      recordConversation('claude', CLAUDE_SESSION, path);
      const tool = await readWorkerEntries({ config, cwd, worker: worker() });
      expect(tool.entries).toEqual([{ ts: TS, kind: 'tool', text: 'Bash: npm test' }]);

      const tools = Array.from({ length: 60 }, (_, index) => claudeTool(`step ${index}`)).join('');
      writeFileSync(path, claudeAnswer('the answer') + tools);
      const run = await readWorkerEntries({ config, cwd, worker: worker(), limit: 40 });
      expect(run.entries).toHaveLength(40);
      expect(run.last_answer?.text).toBe('the answer');
    });

    it('keeps prompts and failed results, and leaves out thinking, successful results and sidechains', async () => {
      const lines = [
        { type: 'user', timestamp: TS, message: { role: 'user', content: 'please fix' } },
        { type: 'assistant', timestamp: TS, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] } },
        { type: 'user', timestamp: TS, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'ok' }] } },
        { type: 'user', timestamp: TS, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'boom' }] } },
        { type: 'assistant', timestamp: TS, isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'side' }] } },
      ];
      recordConversation('claude', CLAUDE_SESSION, transcript('claude.jsonl', lines.map((line) => `${JSON.stringify(line)}\n`).join('')));
      const result = await readWorkerEntries({ config, cwd, worker: worker() });
      expect(result.entries.map((entry) => [entry.kind, entry.text])).toEqual([
        ['prompt', 'please fix'],
        ['tool_error', 'boom'],
      ]);
    });

    it('finds the transcript under the projects directory when the record has no transcript path', async () => {
      recordConversation('claude', CLAUDE_SESSION, null);
      const dir = join(claudeDir, 'projects', encodeProjectPath(cwd));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${CLAUDE_SESSION}.jsonl`), claudeAnswer('found'));

      const result = await readWorkerEntries({ config, cwd, worker: worker() });
      expect(result.source).toBe('claude');
      expect(texts(result)).toEqual(['found']);
      expect(claudeTranscriptPath(cwd, CLAUDE_SESSION)).toBe(join(dir, `${CLAUDE_SESSION}.jsonl`));
    });

    it('finds a transcript in another project directory and returns null when there is none', () => {
      const other = join(claudeDir, 'projects', 'other-project');
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, `${CLAUDE_SESSION}.jsonl`), claudeAnswer('elsewhere'));
      expect(claudeTranscriptPath(cwd, CLAUDE_SESSION)).toBe(join(other, `${CLAUDE_SESSION}.jsonl`));
      expect(claudeTranscriptPath(cwd, 'missing-session')).toBeNull();
    });
  });

  describe('Codex transcript', () => {
    const codexWorker = (): WorkerInfo => worker({ worker_cli: 'codex', launch_env: {} });

    it('shows a turn written in both record families once', async () => {
      const path = rollout(CODEX_SESSION, codexMessage('assistant', 'done') + codexEvent('agent_message', 'done'));
      recordConversation('codex', CODEX_SESSION, path);
      const result = await readWorkerEntries({ config, cwd, worker: codexWorker() });
      expect(result.source).toBe('codex');
      expect(result.entries.map((entry) => [entry.kind, entry.text])).toEqual([['answer', 'done']]);
    });

    it('shows a turn written only as an event as an answer', async () => {
      const path = rollout(CODEX_SESSION, codexEvent('agent_message', 'only here'));
      recordConversation('codex', CODEX_SESSION, path);
      const result = await readWorkerEntries({ config, cwd, worker: codexWorker() });
      expect(result.entries.map((entry) => [entry.kind, entry.text])).toEqual([['answer', 'only here']]);
    });

    it('shows a pair split between two reads as one entry', async () => {
      const path = rollout(CODEX_SESSION, codexMessage('user', 'continue'));
      recordConversation('codex', CODEX_SESSION, path);
      const first = await readWorkerEntries({ config, cwd, worker: codexWorker() });
      expect(texts(first)).toEqual(['continue']);

      appendFileSync(path, codexEvent('user_message', 'continue'));
      const next = await readWorkerEntries({ config, cwd, worker: codexWorker(), cursor: first.cursor });
      expect(next.entries).toEqual([]);
      expect(first.entries.length + next.entries.length).toBe(1);
    });

    it('shows two repeated turns, each written in both families, as two entries', async () => {
      const path = rollout(
        CODEX_SESSION,
        codexMessage('user', 'continue') + codexEvent('user_message', 'continue')
          + codexMessage('user', 'continue') + codexEvent('user_message', 'continue'),
      );
      recordConversation('codex', CODEX_SESSION, path);
      const result = await readWorkerEntries({ config, cwd, worker: codexWorker() });
      expect(texts(result)).toEqual(['continue', 'continue']);
    });

    it('masks a credential in the decoded arguments of a call without a command', async () => {
      // A GitLab token without a digit: once its JSON `\n` is serialized in front of it, it is no longer at a word boundary,
      // so only masking the decoded value finds it.
      const secret = ['glpat', 'abcdefghijklmnopqrst'].join('-');
      const call = JSON.stringify({
        type: 'response_item',
        timestamp: TS,
        payload: { type: 'function_call', name: 'apply', arguments: JSON.stringify({ note: `first line\n${secret}` }) },
      });
      recordConversation('codex', CODEX_SESSION, rollout(CODEX_SESSION, `${call}\n`));
      const result = await readWorkerEntries({ config, cwd, worker: codexWorker() });
      expect(texts(result)).toHaveLength(1);
      expect(texts(result)[0]).toContain('***');
      expect(texts(result)[0]).not.toContain(secret);
    });

    it('maps a shell function call to a tool entry with its command', async () => {
      const call = JSON.stringify({
        type: 'response_item',
        timestamp: TS,
        payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['npm', 'test'] }) },
      });
      recordConversation('codex', CODEX_SESSION, rollout(CODEX_SESSION, `${call}\n`));
      const result = await readWorkerEntries({ config, cwd, worker: codexWorker() });
      expect(result.entries.map((entry) => [entry.kind, entry.text])).toEqual([['tool', 'shell: npm test']]);
    });
  });

  describe('panel', () => {
    it('reads a worker with no transcript from its panel, and only what changed since', async () => {
      const gemini = worker({ worker_cli: 'gemini', pane_id: '%3' });
      const first = await readWorkerEntries({ config, cwd, worker: gemini, paneText: 'Build ok' });
      expect(first.source).toBe('terminal');
      expect(first.source_note).toBe('this provider has no readable transcript');
      expect(texts(first)).toEqual(['Build ok']);

      const same = await readWorkerEntries({ config, cwd, worker: gemini, cursor: first.cursor, paneText: 'Build ok' });
      expect(same.entries).toHaveLength(0);

      const changed = await readWorkerEntries({ config, cwd, worker: gemini, cursor: first.cursor, paneText: 'Build ok\nTests pass' });
      expect(changed.restarted).toBe(false);
      expect(texts(changed)).toEqual(['Build ok\nTests pass']);
    });

    it('keeps the end of a panel longer than 2000 characters', async () => {
      const result = await readWorkerEntries({
        config,
        cwd,
        worker: worker({ worker_cli: 'gemini', pane_id: '%3' }),
        paneText: `${'a'.repeat(2500)}END`,
      });
      expect(texts(result)).toEqual([`...${'a'.repeat(1994)}END`]);
    });

    it('throws when the panel cannot be read and no conversation is recorded', async () => {
      await expect(readWorkerEntries({ config, cwd, worker: worker() })).rejects.toThrow(
        'The panel of worker-1 cannot be read and no conversation is recorded.',
      );
    });

    it('keeps the cursor hash when the panel cannot be read and a conversation is recorded', async () => {
      recordConversation('claude', CLAUDE_SESSION, join(root, 'missing.jsonl'));
      const first = await readWorkerEntries({ config, cwd, worker: worker(), paneText: 'Build ok' });
      expect(texts(first)).toEqual(['Build ok']);

      const failed = await readWorkerEntries({ config, cwd, worker: worker(), cursor: first.cursor });
      expect(failed.entries).toEqual([]);
      expect(panelHash(failed.cursor)).toBe(panelHash(first.cursor));
    });

    it('names the earlier launch when the recorded conversation belongs to it', async () => {
      recordConversation('claude', CLAUDE_SESSION, transcript('claude.jsonl', claudeAnswer('old')), 'fedcba9876543210');
      const result = await readWorkerEntries({ config, cwd, worker: worker(), paneText: 'panel' });
      expect(result.source).toBe('terminal');
      expect(result.source_note).toBe('the recorded conversation belongs to an earlier launch');
      expect(result.session_id).toBeNull();
    });
  });

  describe('acceptance', () => {
    it('reads without discover and writes nothing', async () => {
      const path = transcript('claude.jsonl', claudeAnswer('one'));
      recordConversation('claude', CLAUDE_SESSION, path);
      const recordPath = join(workerDir, 'provider-session.json');
      const recordBefore = readFileSync(recordPath, 'utf8');
      const filesBefore = readdirSync(workerDir).sort();

      await readWorkerEntries({ config, cwd, worker: worker() });
      expect(readFileSync(recordPath, 'utf8')).toBe(recordBefore);
      expect(readdirSync(workerDir).sort()).toEqual(filesBefore);
    });

    it('writes no record for a Codex worker without one when discover is off', async () => {
      const filesBefore = readdirSync(workerDir).sort();
      const result = await readWorkerEntries({
        config,
        cwd,
        worker: worker({ worker_cli: 'codex', launch_env: {} }),
        paneText: 'panel',
      });
      expect(result.source_note).toBe('no recorded conversation');
      expect(readdirSync(workerDir).sort()).toEqual(filesBefore);
    });

    it('rejects a cursor that does not decode', async () => {
      await expect(readWorkerEntries({ config, cwd, worker: worker(), cursor: 'not a cursor!' })).rejects.toThrow('Invalid cursor');
      const wrongShape = Buffer.from(JSON.stringify({ v: 2, source: 'claude' })).toString('base64url');
      await expect(readWorkerEntries({ config, cwd, worker: worker(), cursor: wrongShape })).rejects.toThrow('Invalid cursor');
    });
  });
});
