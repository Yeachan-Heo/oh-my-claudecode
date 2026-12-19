import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectSessionFormat } from '../detect.js';
import { boundDocumentBody, renderImportDocument } from '../render.js';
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

const rolloutLines = (records: unknown[]): string => `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;

const SESSION_META = { type: 'session_meta', payload: { id: 'rollout-2', cwd: '/work/app', title: 'Mirror check' } };
const AGENTS_PREAMBLE = '# AGENTS.md instructions for /work/app\n\nAlways run the tests.';
const ENVIRONMENT_PREAMBLE = '<environment_context>\n  <cwd>/work/app</cwd>\n</environment_context>';

/** A turn as a response item. */
const responseMessage = (role: 'user' | 'assistant', text: string) => ({
  type: 'response_item',
  payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});

/** The same turn as an event_msg mirror, which some Codex versions write next to the response item. */
const mirror = (type: 'user_message' | 'agent_message', message: string) => ({ type: 'event_msg', payload: { type, message } });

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
    expect(JSON.stringify(provenance)).not.toContain(root);
  });

  it('imports each turn of a dual-write rollout once, from the event messages, and no preamble', () => {
    const source = join(root, 'dual.jsonl');
    writeFileSync(
      source,
      rolloutLines([
        SESSION_META,
        responseMessage('user', AGENTS_PREAMBLE),
        responseMessage('user', ENVIRONMENT_PREAMBLE),
        responseMessage('user', 'Fix the flaky test'),
        mirror('user_message', 'Fix the flaky test'),
        responseMessage('assistant', 'Fixed the timer.'),
        mirror('agent_message', 'Fixed the timer.'),
        responseMessage('user', 'Thanks'),
        mirror('user_message', 'Thanks'),
        responseMessage('assistant', 'You are welcome.'),
        mirror('agent_message', 'You are welcome.'),
      ]),
    );

    const result = importSessionFile(source, { importsDir });

    expect(result).toMatchObject({ messages: 4 });
    const document = readFileSync(result.documentPath, 'utf8');
    for (const text of ['Fix the flaky test', 'Fixed the timer.', 'Thanks', 'You are welcome.']) {
      expect(document.split(text).length - 1, text).toBe(1);
    }
    expect(document).not.toContain('AGENTS.md instructions');
    expect(document).not.toContain('environment_context');
  });

  it('reads the response items of a rollout with no event messages and skips its preambles', () => {
    const source = join(root, 'response-only.jsonl');
    writeFileSync(
      source,
      rolloutLines([
        SESSION_META,
        responseMessage('user', AGENTS_PREAMBLE),
        responseMessage('user', ENVIRONMENT_PREAMBLE),
        responseMessage('user', 'Fix the flaky test'),
        responseMessage('assistant', 'Fixed the timer.'),
      ]),
    );

    const result = importSessionFile(source, { importsDir });

    expect(result).toMatchObject({ messages: 2 });
    const document = readFileSync(result.documentPath, 'utf8');
    expect(document).toContain('Fix the flaky test');
    expect(document).toContain('Fixed the timer.');
    expect(document).not.toContain('AGENTS.md instructions');
    expect(document).not.toContain('environment_context');
  });

  it('attaches the tool evidence of a turn to its assistant message, not to the user message before it', () => {
    const source = join(root, 'evidence.jsonl');
    writeFileSync(
      source,
      rolloutLines([
        SESSION_META,
        mirror('user_message', 'fix build'),
        { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['git', 'log', '-1'] }) } },
        { type: 'response_item', payload: { type: 'function_call_output', output: 'abc123 last commit' } },
        mirror('agent_message', 'done'),
      ]),
    );

    const result = importSessionFile(source, { importsDir });

    expect(result).toMatchObject({ messages: 2 });
    const [beforeAssistant, assistant] = readFileSync(result.documentPath, 'utf8').split('### Assistant');
    expect(beforeAssistant).toContain('fix build');
    expect(beforeAssistant).not.toContain('Tool/file evidence');
    expect(assistant).toContain('done');
    expect(assistant).toContain('Tool/file evidence:');
    expect(assistant).toContain('$ shell git log -1');
    expect(assistant).toContain('→ abc123 last commit');
  });

  it('redacts a key that the 400-character evidence cut would split, before the cut', () => {
    const source = join(root, 'straddle.jsonl');
    // The key starts at character 388, so the cut at 399 leaves `sk-` and eight characters: too short for any rule.
    const token = 'sk-AbCdEfGh1Jk2Lm3Np4Qr5St6Uv7Wx8';
    writeFileSync(
      source,
      rolloutLines([
        SESSION_META,
        mirror('user_message', 'show env'),
        { type: 'response_item', payload: { type: 'function_call_output', output: `${'x'.repeat(387)} ${token}` } },
        mirror('agent_message', 'done'),
      ]),
    );

    const result = importSessionFile(source, { importsDir });

    const document = readFileSync(result.documentPath, 'utf8');
    expect(document).toContain('sk-***');
    expect(document).not.toContain('AbCdEfGh');
  });

  it('does not quarantine the event bookkeeping of a Codex rollout', () => {
    const source = join(root, 'event-bookkeeping.jsonl');
    writeFileSync(
      source,
      rolloutLines([
        SESSION_META,
        { type: 'event_msg', payload: { type: 'task_started' } },
        mirror('user_message', 'run it'),
        { type: 'event_msg', payload: { type: 'exec_command_end', exit_code: 0 } },
        { type: 'event_msg', payload: { type: 'task_complete' } },
        mirror('agent_message', 'done'),
      ]),
    );

    const result = importSessionFile(source, { importsDir });

    expect(result).toMatchObject({ messages: 2, quarantined: 0 });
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

  it('does not quarantine the bookkeeping records of a Claude Code transcript', () => {
    const source = join(root, 'bookkeeping.jsonl');
    writeFileSync(
      source,
      [
        transcriptLine({ type: 'permission-mode', permissionMode: 'default', sessionId: 'cc-2' }),
        transcriptLine({ type: 'user', sessionId: 'cc-2', cwd: '/work/app', message: { role: 'user', content: 'question' } }),
        transcriptLine({ type: 'attachment', sessionId: 'cc-2', attachment: { type: 'hook_success' } }),
        transcriptLine({ type: 'progress', sessionId: 'cc-2', data: {} }),
        transcriptLine({ type: 'assistant', sessionId: 'cc-2', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } }),
        transcriptLine({ type: 'ai-title', sessionId: 'cc-2', aiTitle: 'Demo' }),
        transcriptLine({ type: 'last-prompt', sessionId: 'cc-2', lastPrompt: 'question' }),
      ].join('\n') + '\n',
    );

    const result = importSessionFile(source, { importsDir });

    expect(result).toMatchObject({ messages: 2, quarantined: 0 });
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

  it('keeps two same-titled conversations of one export in two documents, each with its own text', () => {
    const source = join(root, 'same-title.json');
    writeFileSync(
      source,
      JSON.stringify([
        { uuid: 'conv-x', name: 'New chat', created_at: '2026-01-01T00:00:00Z', chat_messages: [{ sender: 'human', text: 'first chat text' }] },
        { uuid: 'conv-y', name: 'New chat', created_at: '2026-01-02T00:00:00Z', chat_messages: [{ sender: 'human', text: 'second chat text' }] },
      ]),
    );

    const first = importSessionFile(source, { importsDir, conversationId: 'conv-x' });
    const second = importSessionFile(source, { importsDir, conversationId: 'conv-y' });

    expect(second.documentPath).not.toBe(first.documentPath);
    expect(readFileSync(first.documentPath, 'utf8')).toContain('first chat text');
    expect(readFileSync(first.documentPath, 'utf8')).not.toContain('second chat text');
    expect(readFileSync(second.documentPath, 'utf8')).toContain('second chat text');
  });
});

describe('session import: limits and errors', () => {
  it('keeps the last 5000 messages of a longer conversation, so the document ends with the final turn', () => {
    const messages = Array.from({ length: 5001 }, (_, index) => ({
      role: 'user' as const,
      text: index === 0 ? 'first-turn-marker' : index === 5000 ? 'last-turn-marker' : `turn ${index}`,
    }));

    const { text, truncated } = renderImportDocument({ provider: 'claude', format: 'claude-code-jsonl', messages });

    expect(text).toContain('last-turn-marker');
    expect(text).not.toContain('first-turn-marker');
    expect(text).toContain('1 earlier message omitted');
    expect(truncated).toBe(true);
  });

  let root: string;
  let importsDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-session-import-limits-'));
    importsDir = join(root, 'imports');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const codexEvents = (messages: string[]): string =>
    `${messages.map((message) => JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } })).join('\n')}\n`;

  it('refuses a source above 64 MiB before reading it', () => {
    const source = join(root, 'huge.jsonl');
    writeFileSync(source, '');
    truncateSync(source, 64 * 1024 * 1024 + 1);

    let caught: unknown;
    try {
      importSessionFile(source, { importsDir });
    } catch (error) {
      caught = error;
    }
    expect((caught as SessionImportError).code).toBe('content_too_large');
    expect((caught as SessionImportError).message).toContain('64 MiB');
  });

  it('keeps the last 5000 messages of a longer conversation and says in the document that earlier ones were left out', () => {
    const source = join(root, 'long.jsonl');
    writeFileSync(source, codexEvents(Array.from({ length: 5001 }, (_, index) => `message ${index}`)));

    const result = importSessionFile(source, { importsDir });

    expect(result.messages).toBe(5000);
    const document = readFileSync(result.documentPath, 'utf8');
    expect(document.split('### User').length - 1).toBe(5000);
    expect(document).toContain('message 5000');
    expect(document).not.toContain('message 0\n');
    expect(document).toContain('1 earlier message omitted');
  });

  it('cuts a message above 16000 characters to 16000 characters in the document, with a note', () => {
    const source = join(root, 'wide.jsonl');
    writeFileSync(source, codexEvents(['z'.repeat(20000)]));

    const result = importSessionFile(source, { importsDir });

    const document = readFileSync(result.documentPath, 'utf8');
    const kept = document.split('z').length - 1;
    expect(kept).toBeLessThanOrEqual(16000);
    expect(kept).toBeGreaterThan(15000);
    expect(document).toContain('message cut at 16000 characters');
  });

  it('reports a message cut at 16000 characters as truncated, in the result and in provenance', () => {
    const source = join(root, 'cut-flag.jsonl');
    writeFileSync(source, codexEvents(['z'.repeat(20000)]));

    const result = importSessionFile(source, { importsDir });

    expect(result.truncated).toBe(true);
    const provenance = JSON.parse(readFileSync(result.provenancePath, 'utf8')) as Record<string, unknown>;
    expect(provenance.truncated).toBe(true);
  });

  it('does not report a message of exactly 16000 characters as truncated', () => {
    const source = join(root, 'exact-limit.jsonl');
    writeFileSync(source, codexEvents(['z'.repeat(16000)]));

    expect(importSessionFile(source, { importsDir }).truncated).toBe(false);
  });

  it('keeps a head of 20000 characters, a note, and a tail of 100000 characters of a body above 120000 characters', () => {
    const body = `${'a'.repeat(150000)}${'b'.repeat(150000)}`;

    const bounded = boundDocumentBody(body);

    expect(bounded.truncated).toBe(true);
    expect(bounded.text.startsWith('a'.repeat(20000))).toBe(true);
    expect(bounded.text.endsWith('b'.repeat(100000))).toBe(true);
    expect(bounded.text).toContain('were elided to bound context');
    expect(bounded.text.length).toBeLessThan(20000 + 100000 + 300);
  });

  it('leaves a body of 120000 characters or less untouched', () => {
    const body = 'c'.repeat(120000);

    expect(boundDocumentBody(body)).toEqual({ text: body, truncated: false });
  });

  it('stores at most 2048 characters of a quarantined record, with its hash over the whole record', () => {
    const source = join(root, 'wide-unknown.jsonl');
    // A Claude transcript line first, so the file is detected; the unknown record after it is quarantined.
    writeFileSync(
      source,
      [
        JSON.stringify({ type: 'user', sessionId: 'wide', cwd: '/work/app', message: { role: 'user', content: 'hi' } }),
        JSON.stringify({ type: 'unknown-kind', blob: 'y'.repeat(10000) }),
      ].join('\n') + '\n',
    );

    const result = importSessionFile(source, { importsDir });

    expect(result.quarantined).toBe(1);
    const quarantined = JSON.parse(readFileSync(result.quarantinePath!, 'utf8').trim()) as { line: string; sha256: string };
    expect(quarantined.line.length).toBeLessThanOrEqual(2048);
    expect(quarantined.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('quarantines a corrupt JSONL line with its reason and imports the rest of the conversation', () => {
    const source = join(root, 'corrupt.jsonl');
    writeFileSync(
      source,
      [
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'before the break' } }),
        '{"type":"event_msg", broken',
        JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'after the break' } }),
      ].join('\n') + '\n',
    );

    const result = importSessionFile(source, { importsDir });

    expect(result).toMatchObject({ messages: 2, quarantined: 1 });
    const quarantined = JSON.parse(readFileSync(result.quarantinePath!, 'utf8').trim()) as Record<string, unknown>;
    expect(quarantined).toMatchObject({ record: 2, reason: 'invalid_json' });
    const document = readFileSync(result.documentPath, 'utf8');
    expect(document).toContain('before the break');
    expect(document).toContain('after the break');
  });
});
