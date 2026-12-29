import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * The standalone template (installed without the plugin) runs from a directory where its lib is next to it, as the installer
 * puts it; the work-context test stages it the same way.
 */
function standaloneTemplate(): string {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-gates-template-'));
  cwds.push(root);
  mkdirSync(join(root, 'lib'), { recursive: true });
  cpSync(join(ROOT, 'templates', 'hooks', 'lib'), join(root, 'lib'), { recursive: true });
  cpSync(join(ROOT, 'scripts', 'lib'), join(root, 'lib'), { recursive: true });
  copyFileSync(join(ROOT, 'templates', 'hooks', 'keyword-detector.mjs'), join(root, 'keyword-detector.mjs'));
  return join(root, 'keyword-detector.mjs');
}

let template: string | undefined;
const templateDetector = (): string => {
  template ??= standaloneTemplate();
  return template;
};

/** A git project for the hook: its state root is <project>/.omc, as in the other keyword detector tests. */
function fixtureProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'knowledge-gates-project-'));
  cwds.push(cwd);
  execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
  return cwd;
}

function runKeywordHook(detector: string, cwd: string, prompt: string, sessionId: string, env: NodeJS.ProcessEnv = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'knowledge-gates-home-'));
  try {
    const raw = execFileSync(process.execPath, [detector], {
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

const detectors: Array<[string, () => string]> = [
  ['scripts/keyword-detector.mjs', () => KEYWORD_DETECTOR],
  ['templates/hooks/keyword-detector.mjs', templateDetector],
];

describe.each(detectors)('keyword detector quality gate for knowledge work (OMC_KNOWLEDGE_GATES=1) in %s', (_name, detectorPath) => {
  const ON = { OMC_KNOWLEDGE_GATES: '1' };
  const run = (cwd: string, prompt: string, sessionId: string, env: NodeJS.ProcessEnv = {}): string =>
    runKeywordHook(detectorPath(), cwd, prompt, sessionId, env);

  it('adds the completion gate when a workflow starts on knowledge work, as exactly one block', () => {
    const context = run(fixtureProject(), KNOWLEDGE_PROMPT, 'session-gate-exec', ON);

    const start = context.indexOf(GATE_START);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(context.slice(start, context.indexOf('\n\n', start))).toBe(`${GATE_START}\n${EXECUTION_LINE}`);
  });

  it('adds the planning gate for ralplan on knowledge work', () => {
    const context = run(
      fixtureProject(),
      'ralplan: przygotuj raport o rynku i strategię dla interesariuszy',
      'session-gate-plan',
      ON,
    );

    expect(context).toContain(GATE_START);
    expect(context).toContain(PLANNING_GATE);
    expect(context).not.toContain(EXECUTION_GATE);
  });

  it('adds the planning gate once for the /oh-my-claudecode:ralplan slash form, as for the bare word', () => {
    const context = run(
      fixtureProject(),
      '/oh-my-claudecode:ralplan przygotuj raport o rynku i strategię dla interesariuszy',
      'session-gate-slash-plan',
      ON,
    );

    expect(context.split(GATE_START).length - 1).toBe(1);
    expect(context).toContain(PLANNING_GATE);
  });

  it('gives no gate line when the stored mode is dev, even for a knowledge prompt', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'dev');

    expect(run(cwd, KNOWLEDGE_PROMPT, 'session-gate-dev', ON)).not.toContain(GATE_START);
  });

  it('gives no gate line for a knowledge prompt without a workflow keyword', () => {
    expect(run(fixtureProject(), 'raport o rynku', 'session-gate-none', ON)).not.toContain(GATE_START);
  });

  it('gives no gate line without the switch', () => {
    expect(run(fixtureProject(), KNOWLEDGE_PROMPT, 'session-gate-off')).not.toContain(GATE_START);
  });

  it('still answers the prompt when the stored state cannot be read', () => {
    const cwd = fixtureProject();
    mkdirSync(join(cwd, '.omc', 'state', 'work-context.json'), { recursive: true });

    const context = run(cwd, KNOWLEDGE_PROMPT, 'session-gate-unreadable', ON);
    expect(context).toContain(EXECUTION_GATE);
  });

  it('gives no gate line when the knowledge reading has low confidence', () => {
    // Two knowledge terms against one dev term: the lead is 1, which is low confidence.
    const context = run(fixtureProject(), 'autopilot: przygotuj raport o strategii, popraw błąd', 'session-gate-low', ON);

    expect(context).not.toContain(GATE_START);
  });

  it('gives the gate of the first resolved workflow in priority order', () => {
    // autopilot sorts before ralplan, so its completion criterion is the one given.
    const context = run(
      fixtureProject(),
      'ralplan autopilot: przygotuj raport o rynku i strategię dla interesariuszy',
      'session-gate-order',
      ON,
    );

    expect(context).toContain(EXECUTION_GATE);
    expect(context).not.toContain(PLANNING_GATE);
  });

  // The prompt has one knowledge term and one dev term, a tie, so the project files decide. The scan starts at the project
  // root, as the work-context note does, not at the session directory.
  it('reads the project root, not the session subdirectory, when the code lives at the root', () => {
    const cwd = fixtureProject();
    writeFileSync(join(cwd, 'package.json'), '{}\n');
    writeFileSync(join(cwd, 'index.ts'), 'export {};\n');
    mkdirSync(join(cwd, 'docs'));
    writeFileSync(join(cwd, 'docs', 'a.md'), '# a\n');
    writeFileSync(join(cwd, 'docs', 'b.docx'), 'b');
    writeFileSync(join(cwd, 'docs', 'c.pdf'), 'c');

    const context = run(join(cwd, 'docs'), 'autopilot: przygotuj raport o kodzie', 'session-gate-root-dev', ON);

    expect(context).not.toBe('');
    expect(context).not.toContain(GATE_START);
  });

  it('reads the project root, not the session subdirectory, when the documents live at the root', () => {
    const cwd = fixtureProject();
    writeFileSync(join(cwd, 'raport.md'), '# raport\n');
    writeFileSync(join(cwd, 'notatki.docx'), 'n');
    writeFileSync(join(cwd, 'zrodla.pdf'), 'z');
    writeFileSync(join(cwd, 'skrypt.py'), 'print(1)\n');
    mkdirSync(join(cwd, 'wyniki'));
    writeFileSync(join(cwd, 'wyniki', 'analiza.py'), 'print(2)\n');

    const context = run(join(cwd, 'wyniki'), 'autopilot: przygotuj raport o kodzie', 'session-gate-root-knowledge', ON);

    expect(context).toContain(`${GATE_START}\n${EXECUTION_LINE}`);
  });

  it('gives no gate line for a review workflow, which the detector never passes to the gate', () => {
    const context = run(
      fixtureProject(),
      'code review: przygotuj raport o strategii dla interesariuszy',
      'session-gate-review',
      ON,
    );

    expect(context).not.toContain(GATE_START);
  });
});
