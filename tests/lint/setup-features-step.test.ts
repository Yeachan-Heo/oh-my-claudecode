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
const NO_DEFAULT = '**No (default)**';
const SETUP_SUBCOMMANDS = ['list', 'show', 'enable', 'doctor'];
const SKILL_SUBCOMMANDS = ['list', 'show', 'enable', 'disable', 'doctor'];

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

/** Every `omc features <sub>` and `cli.cjs" features <sub>` call with its subcommand, index and rest of line. */
function featureCalls(text: string): { sub: string; index: number; command: string }[] {
  return [...text.matchAll(/(?:\bomc|cli\.cjs"?)\s+features\s+([a-z][a-z-]*)/g)].map((match) => {
    const index = match.index!;
    return { sub: match[1]!, index, command: lineAt(text, index) };
  });
}

/**
 * Where the evidence for a question may start: the numbered item that holds it, or the end of the previous
 * question, whichever comes later. A mode question sits in the same item as the Yes question before it.
 */
function evidenceStart(text: string, at: number, previousEnd: number): number {
  const items = [...text.slice(0, at).matchAll(/^\d+\. \*\*/gm)];
  const itemStart = items.length > 0 ? items[items.length - 1]!.index! : 0;
  return Math.max(previousEnd, itemStart);
}

/** Every question that offers a change (it has the No default) must have a `features show` before it in its item. */
function expectEffectsBeforeChangeQuestions(text: string, label: string): void {
  let previousEnd = 0;
  let changeQuestions = 0;
  for (let at = text.indexOf(QUESTION); at !== -1; at = text.indexOf(QUESTION, at + QUESTION.length)) {
    const line = lineAt(text, at);
    if (line.includes(NO_DEFAULT)) {
      changeQuestions += 1;
      const since = text.slice(evidenceStart(text, at, previousEnd), at);
      expect(
        /features show\s/.test(since),
        `${label}: a question that can change a switch comes before any \`features show\` for its effects`,
      ).toBe(true);
    }
    previousEnd = at + line.length;
  }
  expect(changeQuestions, `${label} must ask at least one question that can change a switch`).toBeGreaterThan(0);
}

/**
 * Every `enable` and `disable` call must come after a question that has the No default. A plain switch needs a
 * Yes option in that question; an enable with `--mode` needs the question to offer the modes.
 */
function expectChangesAnswered(text: string, label: string): void {
  const changes = featureCalls(text).filter((call) => call.sub === 'enable' || call.sub === 'disable');
  expect(changes.length, `${label} must show how a switch is changed`).toBeGreaterThan(0);
  for (const call of changes) {
    const question = text.lastIndexOf(QUESTION, call.index);
    expect(question, `${label}: \`${call.command}\` runs with no question before it`).toBeGreaterThan(-1);
    const line = lineAt(text, question);
    expect(line, `${label}: the question for \`${call.command}\` has no ${NO_DEFAULT} answer`).toContain(NO_DEFAULT);
    if (call.command.includes('--mode')) {
      expect(line, `${label}: \`${call.command}\` is not asked among the modes`).toContain('`modes`');
    } else {
      expect(line, `${label}: \`${call.command}\` runs without a Yes answer in its question`).toContain('**Yes**');
    }
  }
}

function expectOnlySubcommands(text: string, allowed: readonly string[], label: string): void {
  for (const call of featureCalls(text)) {
    expect(allowed, `${label}: \`${call.command}\` uses a command that is not allowed here`).toContain(call.sub);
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

  it('changes nothing without a yes and does not claim that every switch is off', () => {
    const step = setupStep();
    expect(step).toContain("This step changes nothing without the user's yes.");
    expect(step).toContain('Some features are on by default; this step does not change their defaults.');
    expect(step).not.toContain('Every switch in this step is off');
  });

  it('shows effects before every question that can change a switch', () => {
    expectEffectsBeforeChangeQuestions(setupStep(), 'setup step 2.9');
  });

  it('turns a switch on or off only after the question it is answered in', () => {
    expectChangesAnswered(setupStep(), 'setup step 2.9');
  });

  it('turns a feature with modes on only in a mode the user picks', () => {
    const step = setupStep();
    expect(step).toContain('`omc features enable <id> --mode <value>`');
    expect(step).toContain('Never run `enable` without `--mode` for such a feature.');
    expect(step).not.toContain('set its mode in');
  });

  it('gives every list call a --group', () => {
    expectListWithGroup(setupStep(), 'setup step 2.9');
  });

  it('uses only the allowed omc features commands', () => {
    expectOnlySubcommands(setupStep(), SETUP_SUBCOMMANDS, 'setup step 2.9');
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

  it('describes the five commands before its steps, including disable and --mode', () => {
    const commands = SKILL.slice(0, SKILL.indexOf('## Steps'));
    expect(commands).toContain('Use only these five commands');
    expect(commands).toContain('`omc features disable <id>`');
    expect(commands).toContain('`omc features enable <id> --mode <value>`');
  });

  it('shows effects before every question that can change a switch', () => {
    expectEffectsBeforeChangeQuestions(skillSteps(), 'features skill');
  });

  it('turns a switch on or off only after the question it is answered in', () => {
    expectChangesAnswered(skillSteps(), 'features skill');
  });

  it('disables a feature with its effects for when off, after a Yes', () => {
    const steps = skillSteps();
    expect(steps).toContain('with `when` `off`');
    expect(steps).toContain('Run `omc features disable <id>` only after Yes, and show its output.');
  });

  it('turns a feature with modes on only with --mode, in a mode the user picks', () => {
    const steps = skillSteps();
    expect(steps).toContain('Run `omc features enable <id> --mode <value>` only after the user picks that mode');
    expect(steps).toContain('Never run `enable` without `--mode` for such a feature.');
    expect(SKILL).not.toContain('is not changed here');
  });

  it('gives every list call a --group', () => {
    expectListWithGroup(SKILL, 'features skill');
  });

  it('uses only the allowed omc features commands', () => {
    expectOnlySubcommands(SKILL, SKILL_SUBCOMMANDS, 'features skill');
  });

  it('never asks for a secret and never prints a settings value', () => {
    expect(SKILL).toContain('Never ask the user to paste a key, token or secret');
    expect(SKILL).toContain('Never print a value read from a settings or config file');
  });
});
