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
const SETUP_SUBCOMMANDS = ['list', 'show', 'enable', 'doctor', 'bundle list', 'bundle show', 'bundle enable'];
const SKILL_SUBCOMMANDS = ['list', 'show', 'enable', 'disable', 'doctor', 'bundle list', 'bundle show', 'bundle enable', 'bundle disable'];
const CHANGE_SUBCOMMANDS = ['enable', 'disable', 'bundle enable', 'bundle disable'];
const CONSENT_KINDS = ['costs-money', 'removes-protection'];

// Short bad texts. Each one breaks one rule of a bundle change, and every check must reject it.
const BAD_SAVE_WITHOUT_QUESTION = 'Run `omc features bundle enable chat-notifications --pick telegram --plan 3ec7eb03e86b --yes` now.';
const BAD_SAVE_WITHOUT_PLAN = 'AskUserQuestion: "Save?" **No (default)** - Nothing is saved. **Yes** - Save.\nRun `omc features bundle enable chat-notifications --pick telegram --yes`.';
const BAD_ALLOW_WITHOUT_MONEY_QUESTION =
  'AskUserQuestion: "Save?" **No (default)** - Nothing is saved. **Yes** - Save.\nRun `omc features bundle enable chat-notifications --pick telegram --plan 3ec7eb03e86b --yes --allow costs-money`.';
const BAD_BUNDLE_REMOVE = 'Run `omc features bundle remove chat-notifications` to drop it.';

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

interface FeatureCall {
  /** `list`, `show`, `enable`, ... or `bundle` followed by its action, such as `bundle remove`. */
  sub: string;
  index: number;
  command: string;
  /** The code span of the call: its text up to the closing backtick. */
  span: string;
}

/** Every `omc features <sub>` and `cli.cjs" features <sub>` call. A `bundle` call keeps its action in `sub`. */
function featureCalls(text: string): FeatureCall[] {
  return [...text.matchAll(/(?:\bomc|cli\.cjs"?)\s+features\s+(bundle\s+[a-z-]+|[a-z][a-z-]*)/g)].map((match) => {
    const index = match.index!;
    const command = lineAt(text, index);
    return { sub: match[1]!.replace(/\s+/g, ' '), index, command, span: command.split('`')[0]! };
  });
}

/** Every question line that starts before `at`. */
function questionsBefore(text: string, at: number): string[] {
  const lines: string[] = [];
  for (let q = text.indexOf(QUESTION); q !== -1 && q < at; q = text.indexOf(QUESTION, q + QUESTION.length)) {
    lines.push(lineAt(text, q));
  }
  return lines;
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

/** A call that shows the effects of a switch: `features show`, `features bundle show`, or a bundle plan (enable or disable without `--yes`). */
function showsEffects(call: FeatureCall): boolean {
  if (call.sub === 'show' || call.sub === 'bundle show') return true;
  return (call.sub === 'bundle enable' || call.sub === 'bundle disable') && !/--yes\b/.test(call.span);
}

/** Every question that offers a change (it has the No default) must have a `features show` or a bundle plan before it in its item. */
function expectEffectsBeforeChangeQuestions(text: string, label: string): void {
  const calls = featureCalls(text);
  let previousEnd = 0;
  let changeQuestions = 0;
  for (let at = text.indexOf(QUESTION); at !== -1; at = text.indexOf(QUESTION, at + QUESTION.length)) {
    const line = lineAt(text, at);
    if (line.includes(NO_DEFAULT)) {
      changeQuestions += 1;
      const start = evidenceStart(text, at, previousEnd);
      const shown = calls.some((call) => call.index >= start && call.index < at && showsEffects(call));
      expect(shown, `${label}: a question that can change a switch comes before any \`features show\` for its effects`).toBe(true);
    }
    previousEnd = at + line.length;
  }
  expect(changeQuestions, `${label} must ask at least one question that can change a switch`).toBeGreaterThan(0);
}

/**
 * Every enable and disable that changes a switch needs a question before it. A plain switch needs a Yes option in
 * that question; an enable with `--mode` needs the question to offer the modes. A bundle change (`--yes`) needs
 * the same Yes question, a `--plan` code, and a question about each `--allow` kind before it. A bundle call
 * without `--yes` is a plan and changes nothing.
 */
function expectChangesAnswered(text: string, label: string): void {
  const changes = featureCalls(text).filter((call) => CHANGE_SUBCOMMANDS.includes(call.sub));
  expect(changes.length, `${label} must show how a switch is changed`).toBeGreaterThan(0);
  for (const call of changes) {
    const isBundle = call.sub.startsWith('bundle ');
    if (isBundle && !/--yes\b/.test(call.span)) continue;
    const question = text.lastIndexOf(QUESTION, call.index);
    expect(question, `${label}: \`${call.command}\` runs with no question before it`).toBeGreaterThan(-1);
    const line = lineAt(text, question);
    expect(line, `${label}: the question for \`${call.command}\` has no ${NO_DEFAULT} answer`).toContain(NO_DEFAULT);
    if (isBundle) {
      expect(call.span, `${label}: \`${call.command}\` saves with no --plan code`).toMatch(/--plan\s+\S+/);
      expect(line, `${label}: the question for \`${call.command}\` has no Yes answer`).toContain('**Yes**');
      for (const [, kind] of call.span.matchAll(/--allow\s+([a-z-]+)/g)) {
        expect(CONSENT_KINDS, `${label}: \`--allow ${kind}\` is not a consent kind`).toContain(kind);
        const asked = questionsBefore(text, call.index).some((q) => q.includes(NO_DEFAULT) && q.includes(kind!));
        expect(asked, `${label}: \`--allow ${kind}\` has no question about ${kind} before it`).toBe(true);
      }
    } else if (call.command.includes('--mode')) {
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
  const lists = featureCalls(text).filter((call) => call.sub === 'list' || call.sub === 'bundle list');
  expect(lists.length, `${label} must list a feature group`).toBeGreaterThan(0);
  for (const call of lists) {
    expect(call.span, `${label}: \`${call.command}\` has no --group`).toMatch(/--group\s+\S+/);
  }
}

describe('setup step 2.8: memory gaps preview', () => {
  it('falls back to the bundled CLI when omc is not in PATH', () => {
    const start = SETUP.indexOf('## Step 2.8: Autonomous Memory');
    const end = SETUP.indexOf(STEP_START);
    expect(start, 'Step 2.8 must exist').toBeGreaterThan(-1);
    expect(end, 'Step 2.9 must follow Step 2.8').toBeGreaterThan(start);
    const step = SETUP.slice(start, end);
    expect(step).toContain('run `omc memory gaps` in the project directory');
    expect(step).toContain(
      'If `omc` is not in `PATH`, run `node "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/bridge/cli.cjs" memory gaps` instead.',
    );
  });
});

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

  it('plans a bundle before it saves, and asks each consent kind by name with the No default', () => {
    const step = setupStep();
    expect(step).toContain('omc features bundle enable <id> [--pick <id>] [--without <id>]` without `--yes`');
    expect(step).toContain('Use AskUserQuestion once: "Save this bundle plan?"');
    const questions = questionsBefore(step, step.length);
    for (const kind of CONSENT_KINDS) {
      expect(
        questions.some((q) => q.includes(kind) && q.includes(NO_DEFAULT)),
        `setup step 2.9 must ask about ${kind} with the No default`,
      ).toBe(true);
    }
  });
});

describe('setup step 2.9: short bad texts that the checks must reject', () => {
  it('rejects a bundle save with no question before it', () => {
    expect(() => expectChangesAnswered(BAD_SAVE_WITHOUT_QUESTION, 'bad text')).toThrow();
  });

  it('rejects a bundle save with no --plan code', () => {
    expect(() => expectChangesAnswered(BAD_SAVE_WITHOUT_PLAN, 'bad text')).toThrow();
  });

  it('rejects --allow costs-money with no question about money', () => {
    expect(() => expectChangesAnswered(BAD_ALLOW_WITHOUT_MONEY_QUESTION, 'bad text')).toThrow();
  });

  it('rejects bundle remove, which is not a command', () => {
    expect(() => expectOnlySubcommands(BAD_BUNDLE_REMOVE, SETUP_SUBCOMMANDS, 'bad text')).toThrow();
    expect(() => expectOnlySubcommands(BAD_BUNDLE_REMOVE, SKILL_SUBCOMMANDS, 'bad text')).toThrow();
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

  it('describes the nine commands before its steps, including disable, --mode and the bundle commands', () => {
    const commands = SKILL.slice(0, SKILL.indexOf('## Steps'));
    expect(commands).toContain('Use only these nine commands');
    expect(commands).toContain('`omc features disable <id>`');
    expect(commands).toContain('`omc features enable <id> --mode <value>`');
    expect(commands).toContain('`omc features bundle disable <id> [--also <id>]`');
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

describe('features skill: short bad texts that the checks must reject', () => {
  it('rejects a bundle save with no question before it', () => {
    expect(() => expectChangesAnswered(BAD_SAVE_WITHOUT_QUESTION, 'bad text')).toThrow();
  });

  it('rejects a bundle save with no --plan code', () => {
    expect(() => expectChangesAnswered(BAD_SAVE_WITHOUT_PLAN, 'bad text')).toThrow();
  });

  it('rejects --allow costs-money with no question about money', () => {
    expect(() => expectChangesAnswered(BAD_ALLOW_WITHOUT_MONEY_QUESTION, 'bad text')).toThrow();
  });

  it('rejects bundle remove, which is not a command', () => {
    expect(() => expectOnlySubcommands(BAD_BUNDLE_REMOVE, SKILL_SUBCOMMANDS, 'bad text')).toThrow();
  });
});
