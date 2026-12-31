/**
 * SessionStart detaches background children for session-end reconciliation and notifications.
 * A spawn failure (EPERM, EMFILE, ...) is reported asynchronously; an unhandled 'error' event
 * ends the hook before its JSON answer reaches Claude Code, which reports a failed hook.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUNNER = join(ROOT, 'scripts', 'run.cjs');
const SESSION_START = join(ROOT, 'scripts', 'session-start.mjs');

const fixtures: string[] = [];

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SessionStart background children', () => {
  it('keeps the hook output when a detached background spawn fails asynchronously', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-session-start-spawn-'));
    fixtures.push(dir);
    const home = join(dir, 'home');
    const project = join(dir, 'project');
    const plugin = join(dir, 'plugin');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(plugin, { recursive: true });

    const spawnLog = join(dir, 'spawns.log');
    const missingNode = join(dir, 'missing-node');
    expect(existsSync(missingNode)).toBe(false);
    const preload = join(dir, 'fail-background-spawn.cjs');
    writeFileSync(preload, `
      const cp = require('node:child_process');
      const { appendFileSync } = require('node:fs');
      const realSpawn = cp.spawn;
      cp.spawn = function(command, args, options) {
        if (options && options.detached === true && Array.isArray(args) &&
            args[0] === '--input-type=module' && args[1] === '-e') {
          const source = String(args[2] || '');
          const kind = source.includes('/notifications/index.js') ? 'notification'
            : source.includes('/session-end/worker.js') ? 'reconcile' : null;
          if (kind) {
            appendFileSync(${JSON.stringify(spawnLog)}, kind + '\\n');
            return realSpawn.call(this, ${JSON.stringify(missingNode)}, args, options);
          }
        }
        return realSpawn.apply(this, arguments);
      };
    `);

    const result = spawnSync(process.execPath, [RUNNER, SESSION_START], {
      cwd: project,
      input: JSON.stringify({
        hook_event_name: 'SessionStart',
        source: 'startup',
        session_id: 'background-spawn-error',
        cwd: project,
      }),
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        XDG_CONFIG_HOME: join(home, '.config'),
        CLAUDE_PLUGIN_ROOT: plugin,
        OMC_DISABLE_MULTIREPO: '1',
        OMC_HOOK_BACKGROUND_CHILD: '1',
        NODE_OPTIONS: `--require "${preload}"`,
      },
    });

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout);
    expect(output.continue).toBe(true);
    expect(readFileSync(spawnLog, 'utf8').trim().split('\n')).toEqual(['reconcile', 'notification']);
  }, 25_000);
});
