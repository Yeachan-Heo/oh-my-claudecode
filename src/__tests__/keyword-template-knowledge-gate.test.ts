import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

// The template runs the way a standalone install places it: its own hooks/ directory with the shared lib and the bundled
// skills beside it. The gate text must equal the one in scripts/keyword-detector.mjs.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATE_ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), 'keyword-template-knowledge-gate-')));
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'keyword-detector.mjs');
const GATE_START = '[OMC CONTEXT: knowledge]';
// ultragoal is explicit-only: a bare `ultragoal:` prefix does not start it, so the prompt names an activation verb.
const KNOWLEDGE_PROMPT = 'use ultragoal: przygotuj raport o rynku i strategię dla interesariuszy';
const SESSION_ID = 'session-template-knowledge-gate';

interface HookOutput {
  hookSpecificOutput?: { additionalContext?: string };
}

beforeAll(() => {
  copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
  cpSync(join(root, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
  cpSync(join(root, 'skills'), join(TEMPLATE_ROOT, 'skills'), { recursive: true });
  provisionStandaloneStateLockBridge(root, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));
});

afterAll(() => rmSync(TEMPLATE_ROOT, { recursive: true, force: true }));

// The gate line for ultragoal as scripts/keyword-detector.mjs writes it; the template must carry the same text.
function scriptsUltragoalGate(): string {
  const source = readFileSync(join(root, 'scripts', 'keyword-detector.mjs'), 'utf-8');
  const match = /\['ultragoal', '([^']+)'\]/.exec(source);
  if (!match) throw new Error('ultragoal gate line not found in scripts/keyword-detector.mjs');
  return match[1];
}

// Each run gets its own HOME and project cwd, so the result does not depend on the host or the real HOME.
// `gate` undefined removes OMC_KNOWLEDGE_GATES from the child env, so an inherited value cannot leak in.
// `inspect` receives the project directory and the hook's additional context before both are removed.
function runTemplateIn<T>(prompt: string, gate: string | undefined, inspect: (cwd: string, context: string) => T): T {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'keyword-template-knowledge-gate-home-')));
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'keyword-template-knowledge-gate-cwd-')));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'test',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_TEAM_WORKER: '',
      OMC_STATE_DIR: '',
      CLAUDE_PLUGIN_ROOT: '',
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
    };
    delete env.OMC_KNOWLEDGE_GATES;
    if (gate !== undefined) env.OMC_KNOWLEDGE_GATES = gate;

    const raw = execFileSync(process.execPath, [TEMPLATE_PATH], {
      cwd,
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd,
        session_id: SESSION_ID,
        prompt,
      }),
      encoding: 'utf-8',
      env,
      timeout: 15000,
    }).trim();

    const output = JSON.parse(raw) as HookOutput;
    return inspect(cwd, output.hookSpecificOutput?.additionalContext ?? '');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}

function runTemplate(prompt: string, gate: string | undefined): string {
  return runTemplateIn(prompt, gate, (_cwd, context) => context);
}

// The session state file a hook run writes for `stateName`, under the project's .omc root (the cwd is a git repository root).
function sessionStatePath(cwd: string, stateName: string): string {
  return join(cwd, '.omc', 'state', 'sessions', SESSION_ID, `${stateName}-state.json`);
}

describe('templates/hooks/keyword-detector.mjs knowledge gate for ultragoal', () => {
  it('adds the Quality gate line for ultragoal on knowledge work with OMC_KNOWLEDGE_GATES=1', () => {
    const context = runTemplate(KNOWLEDGE_PROMPT, '1');

    expect(context).toContain(`${GATE_START}\n${scriptsUltragoalGate()}`);
  });

  it('uses the same gate text as scripts/keyword-detector.mjs', () => {
    const context = runTemplate(KNOWLEDGE_PROMPT, '1');
    const start = context.indexOf(GATE_START);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(context.slice(start, context.indexOf('\n\n', start))).toBe(`${GATE_START}\n${scriptsUltragoalGate()}`);
  });

  it('gives no knowledge gate line without the switch', () => {
    expect(runTemplate(KNOWLEDGE_PROMPT, undefined)).not.toContain(GATE_START);
  });

  it('gives no knowledge gate line with the switch set to 0', () => {
    expect(runTemplate(KNOWLEDGE_PROMPT, '0')).not.toContain(GATE_START);
  });
});

describe('templates/hooks/keyword-detector.mjs state modes', () => {
  it.each([
    ['ultragoal', KNOWLEDGE_PROMPT],
    ['ralplan', 'use ralplan to fix src/notes.md'],
    ['ralph', 'use ralph to fix src/notes.md'],
    ['autopilot', 'autopilot fix src/notes.md'],
  ])('writes an active session state file for %s', (stateName, prompt) => {
    const state = runTemplateIn(prompt, undefined, (cwd) => {
      const statePath = sessionStatePath(cwd, stateName);
      return existsSync(statePath) ? (JSON.parse(readFileSync(statePath, 'utf-8')) as { active?: unknown }) : null;
    });

    expect(state?.active).toBe(true);
  });

  it('starts no state mode from a pasted system echo, including ultragoal and ralplan', () => {
    // The echo signature sits on its own line without a block header, so the block patterns keep the mode keywords.
    // Only the pasted-echo guard keeps ultragoal and ralplan from starting.
    const stateNames = ['ultragoal', 'ralplan', 'ralph', 'autopilot'];
    const started = runTemplateIn(
      `${KNOWLEDGE_PROMPT}\nrun /oh-my-claudecode:cancel to stop\nuse ralplan to fix src/notes.md`,
      undefined,
      (cwd) => stateNames.map((stateName) => existsSync(sessionStatePath(cwd, stateName))),
    );

    expect(started).toEqual([false, false, false, false]);
  });
});
