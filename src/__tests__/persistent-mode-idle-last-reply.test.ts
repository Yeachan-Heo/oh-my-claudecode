import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';

type IdlePayload = { sessionId: string; projectPath: string; lastAssistantMessage?: string };

// Runs the Stop hook of persistent-mode through run.cjs and returns the payload the idle notification was called with.
// The inherited environment never carries OMC_NOTIFY_LAST_REPLY: the caller decides whether the switch is set.
async function idlePayload(extraEnv: Record<string, string>): Promise<IdlePayload> {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  delete inherited.OMC_NOTIFY_LAST_REPLY;
  const tempRoot = mkdtempSync(join(tmpdir(), 'omc-idle-last-reply-'));
  try {
    const pluginRoot = join(tempRoot, 'plugin');
    const projectRoot = join(tempRoot, 'project');
    const markerPath = join(tempRoot, 'idle-marker.json');
    mkdirSync(join(pluginRoot, 'dist', 'notifications'), { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(
      join(pluginRoot, 'dist', 'notifications', 'index.js'),
      `export async function notify(event, payload) {\n` +
        `  await import('node:fs').then(({ writeFileSync }) => writeFileSync(process.env.IDLE_MARKER_PATH, JSON.stringify({ event, payload })));\n` +
        `}\n`,
    );

    execFileSync(
      process.execPath,
      [join(process.cwd(), 'scripts', 'run.cjs'), join(process.cwd(), 'scripts', 'persistent-mode.mjs')],
      {
        input: JSON.stringify({
          cwd: projectRoot,
          session_id: 'session-idle-reply-test',
          last_assistant_message: 'L'.repeat(5000),
        }),
        encoding: 'utf-8',
        env: {
          ...inherited,
          CLAUDE_PLUGIN_ROOT: pluginRoot,
          HOME: join(tempRoot, 'home'),
          OMC_STATE_DIR: join(tempRoot, 'state'),
          IDLE_MARKER_PATH: markerPath,
          ...extraEnv,
        },
      },
    );

    const deadline = Date.now() + 5000;
    while (!existsSync(markerPath) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as { event: string; payload: IdlePayload };
    expect(marker.event).toBe('session-idle');
    return marker.payload;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

describe('session-idle notification carries the last assistant reply', () => {
  it('sends the Stop hook last_assistant_message, cut to 2000 characters, through run.cjs when OMC_NOTIFY_LAST_REPLY=1', async () => {
    const payload = await idlePayload({ OMC_NOTIFY_LAST_REPLY: '1' });
    expect(payload).toEqual({
      sessionId: 'session-idle-reply-test',
      projectPath: expect.any(String),
      lastAssistantMessage: 'L'.repeat(2000),
    });
  }, 60_000);

  it('sends the same payload as before the switch existed when OMC_NOTIFY_LAST_REPLY is unset', async () => {
    const payload = await idlePayload({});
    expect(payload).not.toHaveProperty('lastAssistantMessage');
    expect(Object.keys(payload).sort()).toEqual(['projectPath', 'sessionId']);
  }, 60_000);
});
