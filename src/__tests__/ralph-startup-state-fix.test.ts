/**
 * Tests for issue #5202: ralph Skill state file path fix.
 *
 * Verifies that:
 *   1. initializeRalphStateForSkill writes to ralph-state.json (not ralph.json)
 *   2. The state file is discoverable by resolveSessionStatePathsForHook
 *   3. The state contains required fields
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Import the functions being tested
// Note: Using dynamic import because ralph-startup.mjs is not built as TypeScript
const getInitializeRalphStateForSkill = async () => {
  const { initializeRalphStateForSkill } = await import('../../scripts/lib/ralph-startup.mjs');
  return initializeRalphStateForSkill;
};

const getResolveSessionStatePathsForHook = async () => {
  const { resolveSessionStatePathsForHook } = await import('../../scripts/lib/state-root.mjs');
  return resolveSessionStatePathsForHook;
};

describe.sequential('ralph-startup.mjs: initializeRalphStateForSkill', () => {
  let tempDir: string;
  let sessionId: string;
  let omcRoot: string;
  let oldEnv: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ralph-startup-test-'));
    sessionId = `test-session-${Math.random().toString(36).slice(2, 8)}`;
    omcRoot = join(tempDir, '.omc');
    
    // Note: We do NOT set OMC_STATE_DIR, so state uses the tempDir/.omc path
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should write to ralph-state.json (not ralph.json)', async () => {
    const initFunc = await getInitializeRalphStateForSkill();
    const resolveFunc = await getResolveSessionStatePathsForHook();

    // Initialize ralph state
    const result = await initFunc(tempDir, omcRoot, sessionId, 'test ralph activation');
    expect(result).toBe(true);

    // Use resolveSessionStatePathsForHook to find where the file should be
    const { writePath } = await resolveFunc(tempDir, 'ralph', sessionId);
    
    // The writePath MUST end with ralph-state.json
    expect(writePath.endsWith('ralph-state.json')).toBe(true);
    expect(writePath.endsWith('ralph.json')).toBe(false);

    // The file MUST exist at writePath
    expect(existsSync(writePath)).toBe(true);

    // Verify file contains valid JSON
    const content = readFileSync(writePath, 'utf-8');
    const parsed = JSON.parse(content);
    expect(parsed.active).toBe(true);
    expect(parsed.prd_mode).toBe(true);
  });

  it('should write state with required fields', async () => {
    const initFunc = await getInitializeRalphStateForSkill();
    const resolveFunc = await getResolveSessionStatePathsForHook();

    // Initialize ralph state
    const result = await initFunc(tempDir, omcRoot, sessionId, 'test activation');
    expect(result).toBe(true);

    const { writePath } = await resolveFunc(tempDir, 'ralph', sessionId);
    expect(existsSync(writePath)).toBe(true);

    const stateContent = JSON.parse(readFileSync(writePath, 'utf-8'));

    expect(stateContent).toMatchObject({
      active: true,
      iteration: 1,
      max_iterations: 100,
      prd_mode: true,
      session_id: sessionId,
      project_path: tempDir,
    });

    // Verify required keys are present
    expect(stateContent).toHaveProperty('started_at');
    expect(stateContent).toHaveProperty('prompt');
    expect(stateContent).toHaveProperty('critic_mode');
  });

  it('should be discoverable by resolveSessionStatePathsForHook', async () => {
    const initFunc = await getInitializeRalphStateForSkill();
    const resolveFunc = await getResolveSessionStatePathsForHook();

    // Initialize the state
    const result = await initFunc(tempDir, omcRoot, sessionId, 'test activation');
    expect(result).toBe(true);

    // Use the canonical resolver to find the file
    const { readPath, writePath } = await resolveFunc(tempDir, 'ralph', sessionId);

    // Both paths should point to ralph-state.json
    expect(readPath.endsWith('ralph-state.json')).toBe(true);
    expect(writePath.endsWith('ralph-state.json')).toBe(true);

    // The file should exist at readPath
    expect(existsSync(readPath)).toBe(true);

    // Contents should be valid JSON with expected structure
    const content = JSON.parse(readFileSync(readPath, 'utf-8'));
    expect(content.active).toBe(true);
    expect(content.prd_mode).toBe(true);
    expect(content.session_id).toBe(sessionId);
  });

  it('should handle critic mode flag in prompt', async () => {
    const initFunc = await getInitializeRalphStateForSkill();
    const resolveFunc = await getResolveSessionStatePathsForHook();

    const result = await initFunc(tempDir, omcRoot, sessionId, 'my task --critic=codex');
    expect(result).toBe(true);

    const { writePath } = await resolveFunc(tempDir, 'ralph', sessionId);
    const stateContent = JSON.parse(readFileSync(writePath, 'utf-8'));

    expect(stateContent.critic_mode).toBe('codex');
    // Prompt should have flag stripped
    expect(stateContent.prompt).not.toContain('--critic');
  });

  it('should handle --no-prd flag in prompt', async () => {
    const initFunc = await getInitializeRalphStateForSkill();
    const resolveFunc = await getResolveSessionStatePathsForHook();

    const result = await initFunc(tempDir, omcRoot, sessionId, 'my task --no-prd');
    expect(result).toBe(true);

    const { writePath } = await resolveFunc(tempDir, 'ralph', sessionId);
    const stateContent = JSON.parse(readFileSync(writePath, 'utf-8'));

    // Prompt should have flag stripped
    expect(stateContent.prompt).not.toContain('--no-prd');
    // prd_mode should still be true
    expect(stateContent.prd_mode).toBe(true);
  });

  it('should reject invalid session IDs', async () => {
    const initFunc = await getInitializeRalphStateForSkill();

    // Test invalid session IDs
    const invalidIds = [
      '',
      '-invalid', // starts with dash
      'invalid!session', // has special char
    ];

    for (const invalidId of invalidIds) {
      const result = await initFunc(tempDir, omcRoot, invalidId, 'test');
      expect(result).toBe(false);
    }
  });
});
