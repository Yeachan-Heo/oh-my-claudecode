import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dirname, '../..');
const SETUP = readFileSync(join(REPO_ROOT, 'skills', 'omc-setup', 'phases', '02-configure.md'), 'utf8');
const SKILL = readFileSync(join(REPO_ROOT, 'skills', 'features', 'SKILL.md'), 'utf8');
const GROUPS = readFileSync(join(REPO_ROOT, 'src', 'features', 'feature-panel', 'groups.ts'), 'utf8');

const STEP_START = '## Step 2.9: Optional Features';
const SAVE_PROGRESS = '## Save Progress';
const QUESTION = 'AskUserQuestion';
const ALLOWED_SUBCOMMANDS = ['list', 'show', 'enable', 'doctor'];

function setupStep(): string {
  const start = SETUP.indexOf(STEP_START);
  const end = SETUP.indexOf(SAVE_PROGRESS);
  expect(start, 'Step 2.9 must exist').toBeGreaterThan(-1);
  expect(end, 'Save Progress must exist').toBeGreaterThan(start);
  return SETUP.slice(start, end);
}

function skillSteps(): string {
  const start = SKILL.indexOf('## Steps');
  const end = SKILL.indexOf('## Rules');
  expect(start, 'the skill must have a Steps section').toBeGreaterThan(-1);
  expect(end, 'the skill must have a Rules section').toBeGreaterThan(start);
  return SKILL.slice(start, end);
}

/** The line that holds index `at`, from `at` to the end of the line. Each question and its answers sit on one line. */
function lineAt(text: string, at: number): string {
  const end = text.indexOf('\n', at);
  return text.slice(at, end === -1 ? text.length : end);
}

/** Every `omc features <sub>` and `cli.cjs" features <sub>` call with its subcommand and index. */
function featureCalls(text: string): { sub: string; index: number; command: string }[] {
  return [...text.matchAll(/(?:\bomc|cli\.cjs"?)\s+features\s+([a-z][a-z-]*)/g)].map((match) => {
    const index = match.index!;
    const end = text.indexOf('\n', index);
    return { sub: match[1]!, index, command: text.slice(index, end === -1 ? text.length : end) };
  });
}

/** The questions that offer a yes: each must have a `features show` call since the previous question. */
function expectEffectsBeforeYesQuestions(text: string, label: string): void {
  let previousEnd = 0;
  let questions = 0;
  for (let at = text.indexOf(QUESTION); at !== -1; at = text.indexOf(QUESTION, at + QUESTION.length)) {
    const line = lineAt(text, at);
    questions += 1;
    if (line.includes('**Yes**')) {
      const since = text.slice(previousEnd, at);
      expect(
        /features show\s/.test(since),
        `${label}: a question with a Yes answer comes before any \`features show\` for its effects`,
      ).toBe(true);
    }
    previousEnd = at + line.length;
  }
  expect(questions, `${label} must ask at least one question`).toBeGreaterThan(0);
}

/** Every `features enable` call must sit inside or after a question that offers a yes. */
function expectEnableAfterYes(text: string, label: string): void {
  const enables = featureCalls(text).filter((call) => call.sub === 'enable');
  expect(enables.length, `${label} must show how a feature is turned on`).toBeGreaterThan(0);
  for (const call of enables) {
    const question = text.lastIndexOf(QUESTION, call.index);
    expect(question, `${label}: \`${call.command}\` runs with no question before it`).toBeGreaterThan(-1);
    expect(
      lineAt(text, question).includes('**Yes**'),
      `${label}: \`${call.command}\` runs without a Yes answer in its question`,
    ).toBe(true);
  }
}

function expectOnlyAllowedSubcommands(text: string, label: string): void {
  for (const call of featureCalls(text)) {
    expect(ALLOWED_SUBCOMMANDS, `${label}: \`${call.command}\` uses a command outside the four allowed`).toContain(
      call.sub,
    );
  }
}

function expectListWithGroup(text: string, label: string): void {
  const lists = featureCalls(text).filter((call) => call.sub === 'list');
  expect(lists.length, `${label} must list a feature group`).toBeGreaterThan(0);
  for (const call of lists) {
    expect(call.command, `${label}: \`${call.command}\` has no --group`).toMatch(/--group\s+\S+/);
  }
}

describe('setup step 2.9: optional features', () => {
  it('sits after the autonomous memory step and before Save Progress', () => {
    const memory = SETUP.indexOf('## Step 2.8: Autonomous Memory');
    const start = SETUP.indexOf(STEP_START);
    const save = SETUP.indexOf(SAVE_PROGRESS);
    expect(memory).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(memory);
    expect(save).toBeGreaterThan(start);
  });

  it('is skipped on a resumed Phase 2 boundary and saves no progress itself', () => {
    const step = setupStep();
    const firstLine = step.split('\n').find((line) => line.trim() !== '' && !line.startsWith('## '));
    expect(firstLine).toBe(
      'On a resumed Phase 2 boundary, skip this step (see the Resume-only boundary at the end of Step 2.4).',
    );
    expect(SETUP).toContain('**Resume-only boundary:**');
    expect(step).not.toContain('setup-progress.sh');
  });

  it('shows effects before every question that offers a yes', () => {
    expectEffectsBeforeYesQuestions(setupStep(), 'setup step 2.9');
  });

  it('turns a feature on only after a yes', () => {
    expectEnableAfterYes(setupStep(), 'setup step 2.9');
  });

  it('gives every list call a --group', () => {
    expectListWithGroup(setupStep(), 'setup step 2.9');
  });

  it('uses only the four allowed omc features commands', () => {
    expectOnlyAllowedSubcommands(setupStep(), 'setup step 2.9');
  });

  it('asks the twelve areas, each named by its id', () => {
    const step = setupStep();
    const ids = [...GROUPS.matchAll(/\bid: '([a-z-]+)'/g)].map((match) => match[1]!);
    expect(ids).toHaveLength(12);
    for (const id of ids) {
      expect(step, `setup step 2.9 must offer the area \`${id}\``).toContain(`\`${id}\``);
    }
  });
});

describe('features skill', () => {
  it('is named features and has a description', () => {
    expect(SKILL).toMatch(/^---\nname: features\ndescription: \S/);
  });

  it('is shipped in the plugin manifest and registered', () => {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')) as {
      skills: string[];
    };
    expect(manifest.skills).toContain('./skills/features/');
    const registry = readFileSync(join(REPO_ROOT, 'src', 'workflow', 'registry.ts'), 'utf8');
    expect(registry).toMatch(/entry\(\{ name: 'features', kind: 'skill'/);
  });

  it('describes the four commands before its steps', () => {
    const commands = SKILL.slice(0, SKILL.indexOf('## Steps'));
    expect(commands).toContain('Use only these four commands');
    expect(commands).toContain('only after the user says yes');
  });

  it('shows effects before every question that offers a yes', () => {
    expectEffectsBeforeYesQuestions(skillSteps(), 'features skill');
  });

  it('turns a feature on only after a yes', () => {
    expectEnableAfterYes(skillSteps(), 'features skill');
  });

  it('gives every list call a --group', () => {
    expectListWithGroup(SKILL, 'features skill');
  });

  it('uses only the four allowed omc features commands', () => {
    expectOnlyAllowedSubcommands(SKILL, 'features skill');
  });

  it('never asks for a secret and never prints a settings value', () => {
    expect(SKILL).toContain('Never ask the user to paste a key, token or secret');
    expect(SKILL).toContain('Never print a value read from a settings or config file');
  });
});
