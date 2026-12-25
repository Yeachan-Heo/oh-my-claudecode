import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

const SESSION_START = fileURLToPath(new URL('../../../scripts/session-start.mjs', import.meta.url));
const NOTICE = 'Chat replies are not being received: ';
const TAIL = '. Run /oh-my-claudecode:configure-notifications for help.';

// The reply listener and the redaction helper come from a stub dist: the config and the start outcome are read from env.
const REPLY_LISTENER_STUB = `
export async function buildDaemonConfig() {
  return process.env.REPLY_STUB_NO_CONFIG === '1' ? null : { stub: true };
}
export function startReplyListener() {
  if (process.env.REPLY_STUB_THROW === '1') throw new Error('spawn failed token=ghp_' + 'a'.repeat(30));
  return process.env.REPLY_STUB_OK === '1'
    ? { success: true, message: 'ok' }
    : { success: false, message: 'tmux not available and no Herdr context found' };
}
`;
const REDACT_STUB = `export function redactTokens(s) { return s.replace(/ghp_\\w+/g, '[masked]'); }\n`;

function sessionStartSystemMessage(env: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), 'omc-reply-notice-'));
  const plugin = join(home, 'plugin');
  const dist = join(plugin, 'dist', 'notifications');
  // session-start anchors only a cwd with a .git or .omc-workspace marker and never scans $HOME itself, so the cwd is a child of HOME.
  const work = join(home, 'work');
  mkdirSync(join(work, '.git'), { recursive: true });
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(plugin, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(dist, 'reply-listener.js'), REPLY_LISTENER_STUB);
  writeFileSync(join(dist, 'redact.js'), REDACT_STUB);
  try {
    const result = spawnSync(process.execPath, [SESSION_START], {
      cwd: work,
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'reply-start-notice', cwd: work, source: 'startup' }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, CLAUDE_PLUGIN_ROOT: plugin, OMC_NOTIFY: '0', ...env },
    });
    const output = JSON.parse(result.stdout || '{}') as { systemMessage?: string };
    return output.systemMessage ?? '';
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('reply listener start notice at session start (session-start.mjs)', () => {
  it('names the reason when a configured reply listener does not start (no tmux or Herdr)', () => {
    expect(sessionStartSystemMessage({})).toContain(
      `${NOTICE}tmux not available and no Herdr context found${TAIL}`,
    );
  });

  it('names the reason, masked, when starting the reply listener throws', () => {
    const message = sessionStartSystemMessage({ REPLY_STUB_THROW: '1' });
    expect(message).toContain(`${NOTICE}spawn failed token=[masked]${TAIL}`);
    expect(message).not.toContain('ghp_');
  });

  it('stays silent when no reply is configured', () => {
    expect(sessionStartSystemMessage({ REPLY_STUB_NO_CONFIG: '1' })).not.toContain(NOTICE);
  });

  it('stays silent when the reply listener is already running', () => {
    expect(sessionStartSystemMessage({ REPLY_STUB_OK: '1' })).not.toContain(NOTICE);
  });
});
