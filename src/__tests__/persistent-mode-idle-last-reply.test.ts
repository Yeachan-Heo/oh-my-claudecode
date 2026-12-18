import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';

describe('session-idle notification carries the last assistant reply', () => {
  it('sends the Stop hook last_assistant_message, cut to 2000 characters, through run.cjs', async () => {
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
            ...process.env,
            CLAUDE_PLUGIN_ROOT: pluginRoot,
            HOME: join(tempRoot, 'home'),
            OMC_STATE_DIR: join(tempRoot, 'state'),
            IDLE_MARKER_PATH: markerPath,
          },
        },
      );

      const deadline = Date.now() + 5000;
      while (!existsSync(markerPath) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as {
        event: string;
        payload: { sessionId: string; projectPath: string; lastAssistantMessage?: string };
      };
      expect(marker.event).toBe('session-idle');
      expect(marker.payload).toEqual({
        sessionId: 'session-idle-reply-test',
        projectPath: projectRoot,
        lastAssistantMessage: 'L'.repeat(2000),
      });
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
