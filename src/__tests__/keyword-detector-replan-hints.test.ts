import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { addReplanHint } from '../../scripts/lib/replan-hints.mjs';
import { ultragoalDecisionsPath } from '../ultragoal/artifacts.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = join(root, 'scripts', 'keyword-detector.mjs');
const BLOCK_MARK = '[REPLAN HINTS]';

function runDetector(prompt: string, cwd: string, env: Record<string, string> = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'replan-hints-home-'));
  try {
    const raw = execFileSync(process.execPath, [SCRIPT_PATH], {
      cwd,
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: 'session-replan-hints', prompt }),
      encoding: 'utf-8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_TEAM_WORKER: '',
        OMC_STATE_DIR: '',
        CLAUDE_PLUGIN_ROOT: '',
        OMC_REPLAN_HINTS: '',
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ...env,
      },
      timeout: 15000,
    }).trim();
    const output = JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } };
    return output.hookSpecificOutput?.additionalContext ?? '';
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** The block runs up to the blank line that ends it. */
function blockOf(context: string): string {
  const start = context.indexOf(BLOCK_MARK);
  return start < 0 ? '' : context.slice(start).split('\n\n')[0];
}

function repoWithHint(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'replan-hints-repo-'));
  execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
  // The hook reads hints at the current time, so the hint is created now, not at a fixed date.
  addReplanHint(getOmcRoot(cwd), {
    hint_kind: 'prefer',
    summary: 'Prefer bounded work that produces validated outcome evidence.',
    strength: 'medium',
    source_refs: ['decision:abc123'],
  });
  return cwd;
}

describe('keyword-detector replan hints', () => {
  it('adds the block to an explicit /ralplan start when the switch is on', () => {
    const cwd = repoWithHint();
    try {
      const context = runDetector('/ralplan zaplanuj X', cwd, { OMC_REPLAN_HINTS: '1' });

      expect(context).toContain('[RALPLAN INIT]');
      expect(context).toContain(BLOCK_MARK);
      expect(Buffer.byteLength(blockOf(context), 'utf8')).toBeLessThanOrEqual(600);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('adds the block to a ralplan keyword match without a slash when the switch is on', () => {
    const cwd = repoWithHint();
    try {
      const context = runDetector('ralplan zaplanuj X', cwd, { OMC_REPLAN_HINTS: '1' });

      expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
      expect(context).toContain(BLOCK_MARK);
      expect(Buffer.byteLength(blockOf(context), 'utf8')).toBeLessThanOrEqual(600);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('adds no block when the switch is off', () => {
    const cwd = repoWithHint();
    try {
      expect(runDetector('/ralplan zaplanuj X', cwd)).not.toContain(BLOCK_MARK);
      expect(runDetector('ralplan zaplanuj X', cwd)).not.toContain(BLOCK_MARK);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps the block under 600 bytes with many long hints and keeps the strongest one', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'replan-hints-many-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
      for (let i = 0; i < 20; i += 1) {
        addReplanHint(getOmcRoot(cwd), {
          hint_kind: 'prefer',
          summary: `Filler hint ${String(i).padStart(2, '0')} `.padEnd(200, 'x'),
          strength: 'low',
          source_refs: [`decision:filler-${i}`],
        });
      }
      addReplanHint(getOmcRoot(cwd), {
        hint_kind: 'prefer',
        summary: 'Strongest hint: keep the evidence bounded.',
        strength: 'high',
        source_refs: ['decision:strongest'],
      });

      const block = blockOf(runDetector('/ralplan zaplanuj X', cwd, { OMC_REPLAN_HINTS: '1' }));

      expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(600);
      expect(block).toContain('Strongest hint');
      expect(block.split('\n').filter((line) => line.startsWith('- ')).length).toBeLessThanOrEqual(3);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('still starts ralplan when the hint store is not valid JSON', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'replan-hints-bad-store-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
      const omcRoot = getOmcRoot(cwd);
      mkdirSync(join(omcRoot, 'state'), { recursive: true });
      writeFileSync(join(omcRoot, 'state', 'replan-hints.json'), '{"hints": [');

      const context = runDetector('/ralplan zaplanuj X', cwd, { OMC_REPLAN_HINTS: '1' });

      expect(context).toContain('[RALPLAN INIT]');
      expect(context).not.toContain(BLOCK_MARK);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('reads the decisions of the only plan under plans/ when the hook has no plan id', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'replan-hints-plan-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
      const decisions = ultragoalDecisionsPath(cwd, 'plan-a');
      mkdirSync(dirname(decisions), { recursive: true });
      writeFileSync(decisions, `${JSON.stringify({
        decision_kind: 'human_reward',
        reward: 5,
        reason_summary: 'Planned slice shipped with evidence.',
        preview_id: 'plan1',
        ts: new Date().toISOString(),
      })}\n`);

      const block = blockOf(runDetector('/ralplan zaplanuj X', cwd, { OMC_REPLAN_HINTS: '1' }));

      expect(block).toContain('Planned slice shipped with evidence.');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('adds no block when no hint is active', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'replan-hints-empty-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
      expect(runDetector('/ralplan zaplanuj X', cwd, { OMC_REPLAN_HINTS: '1' })).not.toContain(BLOCK_MARK);
      expect(runDetector('ralplan zaplanuj X', cwd, { OMC_REPLAN_HINTS: '1' })).not.toContain(BLOCK_MARK);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
