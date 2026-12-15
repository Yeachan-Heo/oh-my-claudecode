/**
 * Pins the output of `processHook('persistent-mode')` (the `--hook=persistent-mode`
 * entry used by scripts/persistent-mode.mjs and the non-plugin template for the
 * reviewer gate) for the cases where a Ralph reviewer request is pending.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { processHook, type HookInput } from '../../bridge.js';
import { getStoryGoverningCriteriaRevision, readPrd, writePrd as writeRawPrd, type PRD } from '../../ralph/prd.js';

describe('--hook=persistent-mode reviewer gate output', () => {
  let testDir: string;
  let claudeConfigDir: string;
  let originalClaudeConfigDir: string | undefined;
  const sessionId = 'reviewer-gate-hook-output';

  beforeEach(() => {
    testDir = join(tmpdir(), `reviewer-gate-hook-output-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    claudeConfigDir = join(testDir, '.fake-claude');
    mkdirSync(claudeConfigDir, { recursive: true });
    execSync('git init', { cwd: testDir });

    originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  });

  afterEach(() => {
    if (originalClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    }
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  function sessionDir(): string {
    const dir = join(testDir, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeRalphState(extra: Record<string, unknown> = {}): void {
    writeFileSync(join(sessionDir(), 'ralph-state.json'), JSON.stringify({
      active: true,
      iteration: 4,
      max_iterations: 10,
      session_id: sessionId,
      started_at: new Date().toISOString(),
      prompt: 'Implement issue #1496',
      current_story_id: 'US-001',
      ...extra,
    }));
  }

  // A story that claims passes:true but has no architect approval yet.
  function writePassedUnverifiedPrd(): void {
    const prd: PRD = {
      project: 'Test',
      branchName: 'ralph/test',
      description: 'Reviewer gate hook output',
      userStories: [
        {
          id: 'US-001',
          title: 'Current story',
          description: 'Needs architect sign-off',
          acceptanceCriteria: ['Current story criterion'],
          priority: 1,
          passes: true,
          architectVerified: false,
        },
      ],
    };
    for (const story of prd.userStories) {
      story.completionCriteriaRevision = getStoryGoverningCriteriaRevision(story);
    }
    writeRawPrd(testDir, prd, sessionId);
    expect(readPrd(testDir, sessionId)?.userStories[0].passes).toBe(true);
  }

  function writePendingReviewerRequest(): void {
    const criteriaRevision = readPrd(testDir, sessionId)?.userStories[0].governingCriteriaRevision;
    writeFileSync(join(sessionDir(), 'ralph-verification-state.json'), JSON.stringify({
      pending: true,
      completion_claim: 'US-001 is ready to progress',
      verification_attempts: 0,
      max_verification_attempts: 3,
      requested_at: new Date().toISOString(),
      original_task: 'Implement issue #1496',
      critic_mode: 'architect',
      verification_scope: 'story',
      story_id: 'US-001',
      request_id: 'current-request',
      criteria_revision: criteriaRevision,
    }));
  }

  function stopInput(): HookInput {
    return { sessionId, directory: testDir, stop_reason: 'end_turn' } as HookInput;
  }

  it('blocks the stop with the reviewer prompt while the reviewer request is pending', async () => {
    writeRalphState();
    writePassedUnverifiedPrd();
    writePendingReviewerRequest();

    const result = await processHook('persistent-mode', stopInput());

    expect(result.continue).toBe(false);
    expect(result.message).toContain('request-id="current-request"');
    expect(result.message).toContain('story-id="US-001"');
  });

  it('keeps the reviewer prompt when another mode is also active', async () => {
    writeRalphState();
    writePassedUnverifiedPrd();
    writePendingReviewerRequest();
    writeFileSync(join(sessionDir(), 'ralplan-state.json'), JSON.stringify({
      active: true,
      session_id: sessionId,
      current_phase: 'ralplan',
    }));

    const result = await processHook('persistent-mode', stopInput());

    expect(result.continue).toBe(false);
    expect(result.message).toContain('request-id="current-request"');
    expect(result.message).not.toContain('ralplan-continuation');
  });

  it('does not block on a pending reviewer request when Ralph is not active', async () => {
    writeRalphState({ active: false });
    writePassedUnverifiedPrd();
    writePendingReviewerRequest();

    const result = await processHook('persistent-mode', stopInput());

    expect(result.continue).toBe(true);
    expect(result.message ?? '').not.toContain('request-id="current-request"');
  });
});
