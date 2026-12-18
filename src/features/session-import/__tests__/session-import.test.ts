import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectSessionFormat } from '../detect.js';
import { importSessionFile, SessionImportError } from '../service.js';

const KEY = 'sk-a1B2c3D4e5F6g7H8i9J0k1L2';
const PASSWORD = 'hunter2secret';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

function codexRollout(): string {
  const records = [
    { timestamp: '2026-12-01T10:00:00.000Z', type: 'session_meta', payload: { id: 'rollout-1', cwd: '/work/app', title: 'Fix the build' } },
    { timestamp: '2026-12-01T10:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: `Use key ${KEY} for the API, see commit ${COMMIT}` } },
    { timestamp: '2026-12-01T10:00:02.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['git', 'log', '-1'] }) } },
    { timestamp: '2026-12-01T10:00:03.000Z', type: 'event_msg', payload: { type: 'agent_message', message: `Ran it with --password ${PASSWORD} and it passed.` } },
    { timestamp: '2026-12-01T10:00:04.000Z', type: 'mystery', payload: { token: KEY } },
  ];
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

describe('session import: detection', () => {
  it('detects a Codex rollout from its session_meta record and a Claude Code transcript from its message envelope', () => {
    expect(detectSessionFormat(codexRollout(), undefined)).toEqual({ provider: 'codex', format: 'codex-rollout-jsonl' });
    const claude = '{"type":"user","sessionId":"s1","message":{"role":"user","content":"hi"}}\n';
    expect(detectSessionFormat(claude, undefined)).toEqual({ provider: 'claude', format: 'claude-code-jsonl' });
  });

  it('fails closed on a source that matches no supported envelope, and on a provider that does not match the source', () => {
    expect(() => detectSessionFormat('{"hello":"world"}\n', undefined)).toThrow(SessionImportError);
    expect(() => detectSessionFormat(codexRollout(), 'claude')).toThrow(expect.objectContaining({ code: 'format_mismatch' }));
  });
});

describe('session import: Codex rollout', () => {
  let root: string;
  let source: string;
  let importsDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-session-import-'));
    source = join(root, 'rollout.jsonl');
    importsDir = join(root, 'imports');
    writeFileSync(source, codexRollout());
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes a document, provenance and quarantine with no key or password left in any of the three files', () => {
    const result = importSessionFile(source, { importsDir });

    expect(result).toMatchObject({ provider: 'codex', format: 'codex-rollout-jsonl', messages: 2, quarantined: 1 });
    expect(result.documentPath).toMatch(/fix-the-build-[0-9a-f]{8}\.md$/);
    const document = readFileSync(result.documentPath, 'utf8');
    const provenance = readFileSync(result.provenancePath, 'utf8');
    const quarantine = readFileSync(result.quarantinePath!, 'utf8');
    for (const text of [document, provenance, quarantine]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(PASSWORD);
    }
    expect(result.redactions).toBeGreaterThanOrEqual(2);
    expect(document).toContain(COMMIT);
    expect(document).toContain('<imported-session provider="codex" format="codex-rollout-jsonl">');
  });

  it('records the source digest, the provider, the counts and the basename only in provenance', () => {
    const result = importSessionFile(source, { importsDir });
    const provenance = JSON.parse(readFileSync(result.provenancePath, 'utf8')) as Record<string, unknown>;

    expect(provenance).toMatchObject({
      schemaVersion: 1,
      provider: 'codex',
      sourceFileName: 'rollout.jsonl',
      messages: 2,
      quarantined: 1,
    });
    expect(provenance.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.documentPath).toContain(String(provenance.sourceSha256).slice(0, 8));
    expect(JSON.stringify(provenance)).not.toContain(root);
  });
});

describe('session import: Claude', () => {
  let root: string;
  let importsDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-session-import-claude-'));
    importsDir = join(root, 'imports');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const transcriptLine = (record: unknown): string => JSON.stringify(record);

  it('imports a Claude Code transcript with three user and assistant pairs in order, without thinking or tool calls', () => {
    const source = join(root, 'session.jsonl');
    writeFileSync(
      source,
      [
        transcriptLine({ type: 'user', sessionId: 'cc-1', cwd: '/work/app', message: { role: 'user', content: 'question one' } }),
        transcriptLine({
          type: 'assistant',
          sessionId: 'cc-1',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hidden reasoning' },
              { type: 'text', text: 'answer one' },
              { type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } },
            ],
          },
        }),
        transcriptLine({ type: 'user', sessionId: 'cc-1', message: { role: 'user', content: [{ type: 'tool_result', content: 'listing' }] } }),
        transcriptLine({ type: 'user', sessionId: 'cc-1', message: { role: 'user', content: 'question two' } }),
        transcriptLine({ type: 'assistant', sessionId: 'cc-1', message: { role: 'assistant', content: [{ type: 'text', text: 'answer two' }] } }),
        transcriptLine({ type: 'user', sessionId: 'cc-1', message: { role: 'user', content: 'question three' } }),
        transcriptLine({ type: 'assistant', sessionId: 'cc-1', message: { role: 'assistant', content: [{ type: 'text', text: 'answer three' }] } }),
      ].join('\n') + '\n',
    );

    const result = importSessionFile(source, { importsDir });

    expect(result).toMatchObject({ provider: 'claude', format: 'claude-code-jsonl', messages: 6 });
    const document = readFileSync(result.documentPath, 'utf8');
    expect(document).not.toContain('hidden reasoning');
    expect(document).not.toContain('ls -la');
    const order = ['question one', 'answer one', 'question two', 'answer two', 'question three', 'answer three'].map((text) =>
      document.indexOf(text),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  const exportFile = (root: string): string => {
    const source = join(root, 'conversations.json');
    writeFileSync(
      source,
      JSON.stringify([
        {
          uuid: 'conv-a',
          name: 'Alpha',
          created_at: '2026-01-01T00:00:00Z',
          chat_messages: [
            { sender: 'human', text: 'hello a' },
            { sender: 'assistant', content: [{ type: 'text', text: 'hi a' }] },
          ],
        },
        {
          uuid: 'conv-b',
          name: 'Beta',
          created_at: '2026-01-02T00:00:00Z',
          chat_messages: [{ sender: 'human', content: [{ type: 'text', text: 'hello b' }] }],
        },
      ]),
    );
    return source;
  };

  it('refuses a claude.ai export with several conversations and no conversation id, and names every conversation', () => {
    const source = exportFile(root);

    let caught: unknown;
    try {
      importSessionFile(source, { importsDir });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionImportError);
    expect((caught as SessionImportError).code).toBe('conversation_required');
    expect((caught as SessionImportError).message).toContain('conv-a');
    expect((caught as SessionImportError).message).toContain('conv-b');
  });

  it('imports only the conversation named by the conversation id', () => {
    const source = exportFile(root);

    const result = importSessionFile(source, { importsDir, conversationId: 'conv-b' });

    expect(result).toMatchObject({ provider: 'claude', format: 'claude-export-json', messages: 1 });
    const document = readFileSync(result.documentPath, 'utf8');
    expect(document).toContain('hello b');
    expect(document).not.toContain('hello a');
  });
});
