import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ASSISTANT_TEXT_LINE = JSON.stringify({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
});

export const TOOL_RESULT_LINE = JSON.stringify({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
});

/** A git repository in a fresh temporary directory, with one commit. */
export function makeRepo(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `operate-${name}-`));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
  return dir;
}

/** The tmux server a test pane lives on. The hook writes a pane only together with its server socket. */
export const TEST_TMUX_SOCKET = '/tmp/tmux-1000/default';

/** Writes a SessionStart marker the way scripts/session-start.mjs does, for the given session. */
export function writeMarker(
  omcRoot: string,
  sessionId: string,
  fields: { tmux_pane?: string; tmux_socket?: string; transcript_path?: string; started_at?: string; boot_id?: string },
): void {
  const dir = join(omcRoot, 'state', 'sessions', sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'session-started.json'),
    JSON.stringify({
      session_id: sessionId,
      started_at: new Date().toISOString(),
      cwd: '/unused',
      ...(fields.tmux_pane ? { tmux_socket: TEST_TMUX_SOCKET } : {}),
      ...fields,
    }),
  );
}

/** A transcript file with the given JSONL lines. */
export function writeTranscript(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join('\n')}\n`);
}

export interface FakeClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Time that moves only when the code under test sleeps. */
export function fakeClock(start = 1_000_000): FakeClock {
  let time = start;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
}
