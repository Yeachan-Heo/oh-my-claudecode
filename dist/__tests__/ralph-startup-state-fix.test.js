/**
 * Tests for issue #5202: ralph Skill state file path fix.
 *
 * Verifies that:
 *   1. initializeRalphStateForSkill writes to ralph-state.json (not ralph.json)
 *   2. The state file is discoverable by resolveSessionStatePathsForHook
 *   3. The state contains required fields
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const getInitializeRalphStateForSkill = async () => {
    // @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
    const { initializeRalphStateForSkill } = await import('../../scripts/lib/ralph-startup.mjs');
    return initializeRalphStateForSkill;
};
const getResolveSessionStatePathsForHook = async () => {
    // @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
    const { resolveSessionStatePathsForHook } = await import('../../scripts/lib/state-root.mjs');
    return resolveSessionStatePathsForHook;
};
describe.sequential('ralph-startup.mjs: initializeRalphStateForSkill', () => {
    let tempDir;
    let sessionId;
    let omcRoot;
    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'ralph-startup-test-'));
        sessionId = `test-session-${Math.random().toString(36).slice(2, 8)}`;
        omcRoot = join(tempDir, '.omc');
        // A repository root, so the resolver puts state in tempDir/.omc and never in the real ~/.omc.
        mkdirSync(join(tempDir, '.git'));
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
        expect(writePath).toBe(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'));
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
    });
    it('keeps an active loop of the session: iteration, workflow markers and links survive Skill(ralph) (#5202)', async () => {
        const initFunc = await getInitializeRalphStateForSkill();
        const resolveFunc = await getResolveSessionStatePathsForHook();
        const { writePath } = await resolveFunc(tempDir, 'ralph', sessionId);
        mkdirSync(join(writePath, '..'), { recursive: true });
        const running = { active: true, iteration: 7, max_iterations: 100, prompt: 'from keyword', session_id: sessionId, prd_mode: true, workflow: 'w', workflowRunId: 'r', pipelineTracking: {}, linked_team: true };
        writeFileSync(writePath, JSON.stringify(running));
        expect(await initFunc(tempDir, omcRoot, sessionId, 'Ralph loop activated via Skill tool')).toBe(true);
        expect(JSON.parse(readFileSync(writePath, 'utf-8'))).toEqual(running);
        writeFileSync(writePath, JSON.stringify({ ...running, active: false }));
        expect(await initFunc(tempDir, omcRoot, sessionId, 'new task')).toBe(true);
        expect(JSON.parse(readFileSync(writePath, 'utf-8'))).toMatchObject({ active: true, iteration: 1, prompt: 'new task' });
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
//# sourceMappingURL=ralph-startup-state-fix.test.js.map