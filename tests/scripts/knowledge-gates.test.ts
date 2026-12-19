import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { writeWorkContextMode } from '../../scripts/lib/work-context.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const KEYWORD_DETECTOR = join(ROOT, 'scripts', 'keyword-detector.mjs');
const GATE_START = '[OMC CONTEXT: knowledge]';
const EXECUTION_GATE = 'not a test run';
const EXECUTION_LINE =
  'Quality gate: completion evidence is a review of the deliverable against the stated criteria, not a test run.';
const PLANNING_GATE = 'the plan names the deliverable, audience, sources and acceptance criteria.';
const KNOWLEDGE_PROMPT = 'autopilot: przygotuj raport o rynku i strategię dla interesariuszy';
const cwds: string[] = [];

afterAll(() => {
  for (const cwd of cwds) rmSync(cwd, { recursive: true, force: true });
});

/** A git project for the hook: its state root is <project>/.omc, as in the other keyword detector tests. */
function fixtureProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'knowledge-gates-project-'));
  cwds.push(cwd);
  execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
  return cwd;
}

function runKeywordHook(cwd: string, prompt: string, sessionId: string, env: NodeJS.ProcessEnv = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'knowledge-gates-home-'));
  try {
    const raw = execFileSync(process.execPath, [KEYWORD_DETECTOR], {
      cwd,
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: sessionId, prompt }),
      encoding: 'utf-8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_TEAM_WORKER: '',
        OMC_STATE_DIR: '',
        OMC_KNOWLEDGE_MODE: '',
        OMC_KNOWLEDGE_GATES: '',
        CLAUDE_PLUGIN_ROOT: '',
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

describe('keyword detector quality gate for knowledge work (OMC_KNOWLEDGE_GATES=1)', () => {
  const ON = { OMC_KNOWLEDGE_GATES: '1' };

  it('adds the completion gate when a workflow starts on knowledge work, as exactly one block', () => {
    const context = runKeywordHook(fixtureProject(), KNOWLEDGE_PROMPT, 'session-gate-exec', ON);

    const start = context.indexOf(GATE_START);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(context.slice(start, context.indexOf('\n\n', start))).toBe(`${GATE_START}\n${EXECUTION_LINE}`);
  });

  it('adds the planning gate for ralplan on knowledge work', () => {
    const context = runKeywordHook(
      fixtureProject(),
      'ralplan: przygotuj raport o rynku i strategię dla interesariuszy',
      'session-gate-plan',
      ON,
    );

    expect(context).toContain(GATE_START);
    expect(context).toContain(PLANNING_GATE);
    expect(context).not.toContain(EXECUTION_GATE);
  });

  it('gives no gate line when the stored mode is dev, even for a knowledge prompt', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'dev');

    expect(runKeywordHook(cwd, KNOWLEDGE_PROMPT, 'session-gate-dev', ON)).not.toContain(GATE_START);
  });

  it('gives no gate line for a knowledge prompt without a workflow keyword', () => {
    expect(runKeywordHook(fixtureProject(), 'raport o rynku', 'session-gate-none', ON)).not.toContain(GATE_START);
  });

  it('gives no gate line without the switch', () => {
    expect(runKeywordHook(fixtureProject(), KNOWLEDGE_PROMPT, 'session-gate-off')).not.toContain(GATE_START);
  });

  it('still answers the prompt when the stored state cannot be read', () => {
    const cwd = fixtureProject();
    mkdirSync(join(cwd, '.omc', 'state', 'work-context.json'), { recursive: true });

    const context = runKeywordHook(cwd, KNOWLEDGE_PROMPT, 'session-gate-unreadable', ON);
    expect(context).toContain(EXECUTION_GATE);
  });

  it('gives no gate line when the knowledge reading has low confidence', () => {
    // Two knowledge terms against one dev term: the lead is 1, which is low confidence.
    const context = runKeywordHook(
      fixtureProject(),
      'autopilot: przygotuj raport o strategii, popraw błąd',
      'session-gate-low',
      ON,
    );

    expect(context).not.toContain(GATE_START);
  });

  it('gives the gate of the first resolved workflow in priority order', () => {
    // autopilot sorts before ralplan, so its completion criterion is the one given.
    const context = runKeywordHook(
      fixtureProject(),
      'ralplan autopilot: przygotuj raport o rynku i strategię dla interesariuszy',
      'session-gate-order',
      ON,
    );

    expect(context).toContain(EXECUTION_GATE);
    expect(context).not.toContain(PLANNING_GATE);
  });

  it('gives no gate line for a review workflow, which the detector never passes to the gate', () => {
    const context = runKeywordHook(
      fixtureProject(),
      'code review: przygotuj raport o strategii dla interesariuszy',
      'session-gate-review',
      ON,
    );

    expect(context).not.toContain(GATE_START);
  });
});
