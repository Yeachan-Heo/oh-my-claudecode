// Subagent transcripts at any depth under a session's subagents folder: the usage ledger and the spend admission count each
// one once, and a symbolic link is neither followed nor counted.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error spend-admission.mjs is a plain .mjs module without a declaration file
import { subagentLaunchStop } from '../../scripts/lib/spend-admission.mjs';
import { readUsageRows, scanSessionUsage, sessionKey } from '../../scripts/lib/usage-ledger.mjs';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-nested-agents-')));
  dirs.push(dir);
  return dir;
}

function assistant(id: string, inputTokens: number): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-18T10:00:00Z',
    message: { id, model: 'm-x', usage: { input_tokens: inputTokens, output_tokens: 0 } },
  });
}

/** A session with one main message and a subagent transcript per entry, written at that path below its subagents folder. */
function sessionWith(agents: Record<string, number>): { root: string; transcript: string; key: string } {
  const root = tempRoot();
  const transcript = join(root, 'sess.jsonl');
  writeFileSync(transcript, `${assistant('main-1', 3)}\n`);
  for (const [relative, tokens] of Object.entries(agents)) {
    const file = join(root, 'sess', 'subagents', relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${assistant(`msg-${relative}`, tokens)}\n`);
  }
  return { root, transcript, key: sessionKey('sess', transcript) };
}

function rowsOf(root: string, key: string, agent: string) {
  return readUsageRows(root, { key }).filter((row) => row.agent === agent);
}

/** Lines of the session's ledger file, one per appended row: a row appended twice shows up here, not in readUsageRows. */
function ledgerLines(root: string, key: string): number {
  return readFileSync(join(root, 'usage', `${key}.jsonl`), 'utf8').split('\n').filter(Boolean).length;
}

describe('usage ledger: subagent transcripts at any depth', () => {
  it('counts a subagent transcript under a subfolder once, and a second scan appends nothing', () => {
    const { root, transcript, key } = sessionWith({ 'workflows/w1/agent-n1.jsonl': 40 });
    expect(scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript })).not.toBeNull();
    const ledger = join(root, 'usage', `${key}.jsonl`);
    const size = statSync(ledger).size;
    expect(scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript })).not.toBeNull();
    expect(statSync(ledger).size).toBe(size);
    const rows = rowsOf(root, key, 'agent-n1');
    expect(rows).toHaveLength(1);
    expect(rows[0].input).toBe(40);
  });

  it('keeps two subagents that share a file name at different depths apart', () => {
    const { root, transcript, key } = sessionWith({ 'agent-x.jsonl': 5, 'workflows/w1/agent-x.jsonl': 40 });
    expect(scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript })).not.toBeNull();
    // main, the top-level agent and the nested agent: one row each.
    expect(ledgerLines(root, key)).toBe(3);
    expect(scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript })).not.toBeNull();
    expect(ledgerLines(root, key)).toBe(3);
    expect(rowsOf(root, key, 'agent-x').map((row) => row.input).sort((a, b) => a - b)).toEqual([5, 40]);
  });

  it('the spend admission measures a nested subagent once: its bound is reached at its own spend', () => {
    const { root, transcript } = sessionWith({ 'workflows/w1/agent-n1.jsonl': 40 });
    const stop = (bound: number) => subagentLaunchStop({ stateRoot: root, sessionId: 'sess', transcriptPath: transcript, agentId: 'n1', bound });
    expect(stop(41)).toBeNull();
    expect(stop(40)?.code).toBe('spend_launch_bound_exceeded');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips an unreadable nested subfolder, names it on stderr, and still counts its siblings', () => {
    const { root, transcript, key } = sessionWith({ 'workflows/w1/agent-n1.jsonl': 40, 'locked/agent-n2.jsonl': 7 });
    const locked = join(root, 'sess', 'subagents', 'locked');
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    chmodSync(locked, 0);
    try {
      expect(scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript })).not.toBeNull();
    } finally {
      chmodSync(locked, 0o755);
      spy.mockRestore();
    }
    expect(rowsOf(root, key, 'agent-n1')).toHaveLength(1);
    expect(rowsOf(root, key, 'agent-n2')).toHaveLength(0);
    expect(written.join('')).toContain('[SPEND] subagent folder locked');
  });

  it.skipIf(process.platform === 'win32')('does not follow or count a symbolic link to a subagent transcript', () => {
    const { root, transcript, key } = sessionWith({});
    const outside = join(root, 'outside', 'agent-real.jsonl');
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, `${assistant('linked-1', 70)}\n`);
    mkdirSync(join(root, 'sess', 'subagents'), { recursive: true });
    symlinkSync(outside, join(root, 'sess', 'subagents', 'agent-link.jsonl'));
    expect(scanSessionUsage({ stateRoot: root, key, transcriptPath: transcript })).not.toBeNull();
    expect(rowsOf(root, key, 'agent-link')).toHaveLength(0);
  });
});
