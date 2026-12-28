import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { askCommand } from '../cli/ask.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const EXECUTOR_PROMPT = readFileSync(join(REPO_ROOT, 'agents', 'executor.md'), 'utf8').trim();
const MANAGED_ENV = ['OMC_ASK_ADVISOR_SCRIPT', 'CODEX_HOME'];

let work = '';
let projectDir = '';
let argvFile = '';
let savedCwd = '';
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'omc-repro-ask-'));
  projectDir = join(work, 'repo');
  mkdirSync(projectDir);
  argvFile = join(work, 'argv.json');
  // Stands in for the advisor: it records the arguments it was given and does nothing else.
  const advisor = join(work, 'advisor.cjs');
  writeFileSync(advisor, `require('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\n`);
  savedEnv = Object.fromEntries(MANAGED_ENV.map((name) => [name, process.env[name]]));
  process.env.OMC_ASK_ADVISOR_SCRIPT = advisor;
  delete process.env.CODEX_HOME;
  savedCwd = process.cwd();
  process.chdir(projectDir);
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(work, { recursive: true, force: true });
});

/** The prompt the advisor received: its last argument. */
function advisorPrompt(): string {
  const argv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
  return argv[argv.length - 1];
}

describe('omc ask --agent-prompt reads a role from $CODEX_HOME/prompts when the user has the file', () => {
  it('a user prompt file replaces the package role of the same name', async () => {
    process.env.CODEX_HOME = join(work, 'codex-home');
    mkdirSync(join(process.env.CODEX_HOME, 'prompts'), { recursive: true });
    writeFileSync(join(process.env.CODEX_HOME, 'prompts', 'executor.md'), 'USER-EXECUTOR-ROLE');

    await askCommand(['claude', '--agent-prompt', 'executor', 'zadanie']);

    expect(advisorPrompt()).toBe('USER-EXECUTOR-ROLE\n\nzadanie');
  });

  it('a user prompt file with a role name the package lacks is used', async () => {
    process.env.CODEX_HOME = join(work, 'codex-home');
    mkdirSync(join(process.env.CODEX_HOME, 'prompts'), { recursive: true });
    writeFileSync(join(process.env.CODEX_HOME, 'prompts', 'my-reviewer.md'), 'MY-REVIEWER-ROLE');

    await askCommand(['claude', '--agent-prompt', 'my-reviewer', 'zadanie']);

    expect(advisorPrompt()).toBe('MY-REVIEWER-ROLE\n\nzadanie');
  });
});

describe('omc ask --agent-prompt takes role text from the package', () => {
  it('a repository scope file and prompts directory cannot supply the role text', async () => {
    mkdirSync(join(projectDir, '.omx'));
    writeFileSync(join(projectDir, '.omx', 'setup-scope.json'), JSON.stringify({ scope: 'project' }));
    mkdirSync(join(projectDir, '.codex', 'prompts'), { recursive: true });
    writeFileSync(join(projectDir, '.codex', 'prompts', 'executor.md'), 'PLANTED-REPO-INSTRUCTIONS');

    await askCommand(['claude', '--agent-prompt', 'executor', 'zadanie']);

    expect(advisorPrompt()).toBe(`${EXECUTOR_PROMPT}\n\nzadanie`);
  });

  it('a user whose CODEX_HOME has no prompts directory still gets the package role', async () => {
    process.env.CODEX_HOME = join(work, 'codex-home');
    mkdirSync(process.env.CODEX_HOME);

    await expect(askCommand(['claude', '--agent-prompt', 'executor', 'zadanie'])).resolves.toBeUndefined();

    expect(advisorPrompt()).toBe(`${EXECUTOR_PROMPT}\n\nzadanie`);
  });
});
