/**
 * The ralplan `intent` phase is opt-in (OMC_RALPLAN_INTENT=1). These tests write the phase through the real state_write
 * tool, not a hand-made state file, so they fail when the intent write path is removed or the switch stops gating it.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { processHook, HookInput } from '../bridge.js';
import { stateWriteTool } from '../../tools/state-tools.js';

const SESSION_ID = 'ralplan-intent-session';

// state_write accepts only working directories of the current repository, so the temporary repository is made the
// process working directory for the test.
let cwdSpy: { mockRestore(): void } | undefined;

function useRepository(directory: string): void {
  execFileSync('git', ['init'], { cwd: directory, stdio: 'pipe' });
  cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(directory);
}

function ralplanStatePath(directory: string): string {
  return join(directory, '.omc', 'state', 'sessions', SESSION_ID, 'ralplan-state.json');
}

// session restore reads a top-level session_id and a start time, which state_write does not set from its session_id
// argument, so the test passes them as state fields.
function writeIntentPhase(directory: string) {
  return stateWriteTool.handler({
    mode: 'ralplan',
    active: true,
    current_phase: 'intent',
    started_at: new Date().toISOString(),
    state: { session_id: SESSION_ID },
    session_id: SESSION_ID,
    workingDirectory: directory,
  });
}

afterEach(() => {
  cwdSpy?.mockRestore();
  cwdSpy = undefined;
  vi.unstubAllEnvs();
});

describe('ralplan intent phase (opt-in with OMC_RALPLAN_INTENT=1)', () => {
  it('state_write refuses the intent phase without the switch and writes no state', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ralplan-intent-off-'));
    try {
      useRepository(tempDir);
      vi.stubEnv('OMC_RALPLAN_INTENT', undefined);

      const result = await writeIntentPhase(tempDir);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('OMC_RALPLAN_INTENT=1');
      expect(existsSync(ralplanStatePath(tempDir))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('with the switch on, the intent phase is written, restored after compaction, and blocks a Stop', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ralplan-intent-on-'));
    try {
      useRepository(tempDir);
      vi.stubEnv('OMC_RALPLAN_INTENT', '1');

      const written = await writeIntentPhase(tempDir);
      expect(written.isError).not.toBe(true);

      const restore = await processHook('session-start', { sessionId: SESSION_ID, directory: tempDir } as HookInput);
      expect(restore.continue).toBe(true);
      expect(restore.message).toContain('[RALPLAN MODE RESTORED]');
      expect(restore.message).toContain('Current phase: intent');

      const stop = await processHook('persistent-mode', {
        sessionId: SESSION_ID,
        directory: tempDir,
        stop_reason: 'end_turn',
      } as HookInput);
      expect(stop.continue).toBe(false);
      expect(stop.message).toContain('ralplan-continuation');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
