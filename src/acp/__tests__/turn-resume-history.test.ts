import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AcpAgentSpec } from '../config.js';
import type { SessionRecord } from '../registry.js';
import { runAcpTurn } from '../turn.js';
import { useAcpEnv } from './support.js';

/**
 * A v1 adapter with a transcript: session/load replays the earlier reply as session/update before it answers, as the
 * protocol asks, and a prompt answers with a reply of its own.
 */
const REPLAYING_ADAPTER = [
  "import { createInterface } from 'node:readline';",
  "const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');",
  "const update = (text) => send({ method: 'session/update', params: { sessionId: 'agent-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });",
  "createInterface({ input: process.stdin }).on('line', (line) => {",
  '  const message = JSON.parse(line);',
  '  if (message.id === undefined) return;',
  '  switch (message.method) {',
  "    case 'initialize':",
  "      send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });",
  '      break;',
  "    case 'session/new':",
  "      send({ id: message.id, result: { sessionId: 'agent-s1' } });",
  '      break;',
  "    case 'session/load':",
  "      update('old answer');",
  '      send({ id: message.id, result: {} });',
  '      break;',
  "    case 'session/prompt':",
  "      update('new answer');",
  "      send({ id: message.id, result: { stopReason: 'end_turn' } });",
  '      break;',
  '    default:',
  "      send({ id: message.id, error: { code: -32601, message: 'method not found' } });",
  '  }',
  '});',
].join('\n');

describe('a resumed session turn (through runAcpTurn)', () => {
  useAcpEnv();

  it('answers with its own reply only, not with the earlier reply that session/load replays', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-acp-resume-'));
    const home = mkdtempSync(join(tmpdir(), 'omc-acp-resume-home-'));
    const adapter = join(mkdtempSync(join(tmpdir(), 'omc-acp-adapter-')), 'replaying-agent.mjs');
    writeFileSync(adapter, REPLAYING_ADAPTER);
    const spec: AcpAgentSpec = { command: process.execPath, args: [adapter], envAllow: [], origin: 'user' };
    const resume: SessionRecord = {
      id: 'acp-resume-history',
      alias: 'replay',
      cwd,
      mode: 'session',
      status: 'idle',
      agentSessionId: 'agent-s1',
      createdAt: '2000-01-01T00:00:00.000Z',
      updatedAt: '2000-01-01T00:00:00.000Z',
    };

    const result = await runAcpTurn({
      alias: 'replay',
      spec,
      cwd,
      task: 'again',
      mode: 'session',
      resume,
      env: { PATH: process.env.PATH ?? '', HOME: home, OMC_HOME: home },
      permission: { policy: 'approve-reads', nonInteractiveDeny: true, interactive: false },
      timeoutMs: 10_000,
    });

    // The replay reaches the event stream, so the turn did receive it.
    expect(readFileSync(result.eventsPath, 'utf8')).toContain('old answer');
    expect(result.text).toBe('new answer');
  }, 20_000);
});
