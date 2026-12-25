import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
const ENTRY = join(PROJECT_ROOT, 'src/mcp/channel-server-main.ts');

interface EntryRun {
  code: number | null;
  stderr: string;
}

/**
 * Runs the server entry as a child process: importing it would start the server in this process, since its top level
 * registers the sources and then serves stdio. Stdin is closed at once, which shuts the server down with exit code 0.
 */
function runEntry(): Promise<EntryRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: 'inbox', OMC_CHANNEL_ALLOWED_SENDERS: '' },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    const kill = setTimeout(() => child.kill(), 45_000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(kill);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(kill);
      resolve({ code, stderr });
    });
    child.stdin.end();
  });
}

describe('channel server entry', () => {
  it('registers the inbox source at startup, so OMC_CHANNEL_SOURCES=inbox does not report it as unknown', async () => {
    const run = await runEntry();
    expect(run.stderr).not.toContain('unknown channel source');
    expect(run.code).toBe(0);
  }, 60_000);
});
