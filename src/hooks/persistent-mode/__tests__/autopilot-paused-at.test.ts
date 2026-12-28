import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';

// The autopilot skill writes paused_at before a pause; a parseable string pauses the run. The Stop
// hook's checkAutopilot must release it without blocking and without writing state, as the scripts do.
describe('autopilot paused_at in checkAutopilot', () => {
  it('a parseable paused_at releases without blocking and leaves the state untouched', async () => {
    const { initAutopilot, readAutopilotState, writeAutopilotState } = await import('../../autopilot/state.js');
    const { checkAutopilot } = await import('../../autopilot/enforcement.js');
    const tempDir = mkdtempSync(join(tmpdir(), 'autopilot-paused-at-'));
    const sessionId = 'session-paused-at';
    try {
      execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
      expect(initAutopilot(tempDir, 'Build the parser', sessionId)).not.toBeNull();
      const state = readAutopilotState(tempDir, sessionId)!;
      expect(writeAutopilotState(tempDir, { ...state, paused_at: new Date().toISOString() }, sessionId)).toBe(true);
      const before = JSON.stringify(readAutopilotState(tempDir, sessionId));

      const result = await checkAutopilot(sessionId, tempDir);

      expect(result).toBeNull();
      expect(JSON.stringify(readAutopilotState(tempDir, sessionId))).toBe(before);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('paused_at null still blocks', async () => {
    const { initAutopilot, readAutopilotState, writeAutopilotState } = await import('../../autopilot/state.js');
    const { checkAutopilot } = await import('../../autopilot/enforcement.js');
    const tempDir = mkdtempSync(join(tmpdir(), 'autopilot-paused-at-null-'));
    const sessionId = 'session-paused-at-null';
    try {
      execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
      expect(initAutopilot(tempDir, 'Build the parser', sessionId)).not.toBeNull();
      const state = readAutopilotState(tempDir, sessionId)!;
      expect(writeAutopilotState(tempDir, { ...state, paused_at: null }, sessionId)).toBe(true);

      const result = await checkAutopilot(sessionId, tempDir);

      expect(result?.shouldBlock).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
