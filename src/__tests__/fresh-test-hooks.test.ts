// The fresh-test reminder through the real hooks (scripts/post-tool-verifier.mjs and scripts/persistent-mode.mjs), with
// OMC_FRESH_TEST=1 and OMC_DISCIPLINE=0: the reminder goes out once per edit, a piped check does not clear it, and a
// blocked ultragoal Stop does not spend it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = process.cwd();
const POST_TOOL = join(REPO, 'scripts', 'post-tool-verifier.mjs');
const STOP = join(REPO, 'scripts', 'persistent-mode.mjs');
const NOTE = 'Note for the user';

let TMP = '';
let counter = 0;

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), 'omc-fresh-hooks-'));
});

afterAll(() => {
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

function scenario(label: string, ultragoal = false) {
  counter += 1;
  const home = join(TMP, `home-${label}-${counter}`);
  const project = join(TMP, `project-${label}-${counter}`);
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.claude.json'), JSON.stringify({ projects: {} }));
  mkdirSync(join(project, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  writeFileSync(join(project, 'src', 'a.ts'), 'export const a = 1;\n');
  const session = `hooks-${label}-${Date.now()}-${counter}`;
  const ultragoalFile = join(project, '.omc', 'state', 'sessions', session, 'ultragoal-state.json');
  const setUltragoal = (active: boolean) => {
    const now = new Date().toISOString();
    mkdirSync(join(project, '.omc', 'state', 'sessions', session), { recursive: true });
    writeFileSync(ultragoalFile, JSON.stringify({ active, current_phase: 'executing', session_id: session, started_at: now, updated_at: now, last_checked_at: now }));
  };
  if (ultragoal) setUltragoal(true);
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    TMPDIR: home,
    OMC_FRESH_TEST: '1',
    OMC_DISCIPLINE: '0',
    OMC_JEV_QUIET: '1',
    OMC_JEV_LOG_DIR: join(home, 'jev'),
    ALLOW_ULTRAGOAL_WITHOUT_GOAL: '1',
  };
  const run = (script: string, payload: Record<string, unknown>) => spawnSync(process.execPath, [script], {
    cwd: project,
    input: JSON.stringify({ cwd: project, session_id: session, transcript_path: join(home, 't.jsonl'), ...payload }),
    encoding: 'utf8',
    env,
    timeout: 60000,
  });
  const post = (tool_name: string, tool_input: Record<string, unknown>) => {
    const result = run(POST_TOOL, { hook_event_name: 'PostToolUse', tool_name, tool_input, tool_response: 'ok' });
    expect(result.status).toBe(0);
  };
  const stop = () => {
    const result = run(STOP, { hook_event_name: 'Stop', last_assistant_message: 'All done.' });
    expect(result.status).toBe(0);
    const json = JSON.parse(result.stdout);
    return { decision: json.decision as string | undefined, text: String(json.systemMessage ?? json.reason ?? '') };
  };
  return {
    edit: () => post('Edit', { file_path: join(project, 'src', 'a.ts') }),
    bash: (command: string) => post('Bash', { command }),
    stop,
    setUltragoal,
  };
}

describe('fresh-test reminder through the real hooks', () => {
  it('goes out once per edit', () => {
    const s = scenario('plain');
    s.edit();
    expect(s.stop().text).toContain(NOTE);
    expect(s.stop().text).not.toContain(NOTE);
  });

  it('is not cleared by a piped check, but is cleared by a prefixed bare check', () => {
    const s = scenario('pipe');
    s.edit();
    s.bash('npm test | tail -5');
    expect(s.stop().text).toContain(NOTE);
    s.edit();
    s.bash('cd . && timeout 60 npm test');
    expect(s.stop().text).not.toContain(NOTE);
  });

  it('is not spent by a blocked ultragoal Stop and goes out on the next released Stop', () => {
    const s = scenario('ultragoal', true);
    s.edit();
    const blocked = [s.stop(), s.stop()];
    expect(blocked.every((o) => o.decision === 'block' && !o.text.includes(NOTE))).toBe(true);
    s.setUltragoal(false);
    expect(s.stop().text).toContain(NOTE);
    expect(s.stop().text).not.toContain(NOTE);
  });
});
