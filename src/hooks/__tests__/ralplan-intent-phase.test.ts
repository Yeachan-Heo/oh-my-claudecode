/**
 * The ralplan `intent` phase (written by the plan skill before its first consensus iteration) is a working
 * phase: session restore names it, and the Stop hook keeps the consensus loop going while it is current.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { processHook, HookInput } from '../bridge.js';

function writeRalplanState(directory: string, sessionId: string, currentPhase: string): void {
  const sessionDir = join(directory, '.omc', 'state', 'sessions', sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(
    join(sessionDir, 'ralplan-state.json'),
    JSON.stringify({
      active: true,
      session_id: sessionId,
      current_phase: currentPhase,
      started_at: now,
      updated_at: now,
      last_checked_at: now,
    }, null, 2),
  );
}

describe('ralplan intent phase', () => {
  it('session restore names the intent phase', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ralplan-intent-restore-'));
    try {
      execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
      const sessionId = 'ralplan-intent-restore';
      writeRalplanState(tempDir, sessionId, 'intent');

      const result = await processHook('session-start', { sessionId, directory: tempDir } as HookInput);

      expect(result.continue).toBe(true);
      expect(result.message).toContain('[RALPLAN MODE RESTORED]');
      expect(result.message).toContain('Current phase: intent');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('a Stop in the intent phase blocks like any other working phase', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ralplan-intent-stop-'));
    try {
      execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
      const sessionId = 'ralplan-intent-stop';
      writeRalplanState(tempDir, sessionId, 'intent');

      const stopResult = await processHook('persistent-mode', {
        sessionId,
        directory: tempDir,
        stop_reason: 'end_turn',
      } as HookInput);

      expect(stopResult.continue).toBe(false);
      expect(stopResult.message).toContain('ralplan-continuation');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
