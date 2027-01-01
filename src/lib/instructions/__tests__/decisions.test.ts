import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { instructionsPlanCommand, instructionsProposeCommand } from '../../../cli/commands/instructions.js';
import { listPrs } from '../github.js';
import { addDeclined, decisionsPath, readInstructionsDecisions, updateRemoved, writeInstructionsDecisions } from '../decisions.js';
import { INSTRUCTIONS_END, INSTRUCTIONS_START } from '../file.js';
import {
  captureLogger,
  createSandbox,
  directiveFixture,
  git,
  humanCommit,
  INSTRUCTIONS_BRANCH,
  NOTE_STYLE,
  noteFixture,
  RULE_PNPM,
  RULE_TESTS,
  type Sandbox,
  writeMemory,
} from './helpers.js';

const PNPM_ID = 'dir-1a2b3c4d';
const TESTS_ID = 'dir-aaaaaaaa';
const NOTE_ID = `note-${createHash('sha1').update(NOTE_STYLE).digest('hex').slice(0, 8)}`;
const NO_BRANCH_SHA = '1111111111111111111111111111111111111111';

/** The gh answer for the one closed PR (number 7) whose head is `head`. */
function closedPrs(head: string): string {
  return JSON.stringify([{ number: 7, isCrossRepository: false, headRefOid: head }]);
}

/** The comment the closed-PR workflow posts, with the ids of the rules the PR added. */
function declineComment(ids: string[]): string {
  return JSON.stringify({
    comments: [{ author: { login: 'github-actions' }, body: `Closed without merging.\n<!-- omc-instructions:declined ${ids.join(',')} -->` }],
  });
}

/** The file text without the rule line marked with `id`, as a reviewer leaves it after deleting that line. */
function withoutLine(text: string, id: string): string {
  return text
    .split('\n')
    .filter((line) => !line.includes(`<!-- omc:${id} -->`))
    .join('\n');
}

describe('reviewer decisions', () => {
  it('declines a rule its line was removed from the PR', () => {
    expect(updateRemoved([], ['dir-a', 'dir-b', 'dir-c'], ['dir-a', 'dir-c'])).toEqual(['dir-b']);
  });

  it('keeps earlier removals for rules that are still absent', () => {
    expect(updateRemoved(['dir-old'], ['dir-a'], ['dir-a'])).toEqual(['dir-old']);
  });

  it('accepts a removed rule again when its line is back on the branch', () => {
    expect(updateRemoved(['dir-b'], ['dir-a', 'dir-b'], ['dir-a', 'dir-b'])).toEqual([]);
  });

  it('adds ids once and in order', () => {
    expect(addDeclined(['dir-b'], ['note-x', 'dir-b', 'dir-a'])).toEqual(['dir-a', 'dir-b', 'note-x']);
  });
});

// The fake gh is a POSIX shell script. On Windows spawnSync('gh') does not run it, so the suite is skipped there.
describe.skipIf(process.platform === 'win32')('omc instructions decisions from the PR', () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
  });

  it('plan does not propose a rule whose line a person removed from the PR', async () => {
    await writeMemory(
      sandbox.root,
      [directiveFixture(RULE_PNPM, PNPM_ID), directiveFixture(RULE_TESTS, TESTS_ID)],
      [noteFixture(NOTE_STYLE)],
    );
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    humanCommit(sandbox, (text) => withoutLine(text, PNPM_ID), 'Drop a rule');
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    const added = logger.logs.filter((line) => line.startsWith('+- '));
    expect(added).toHaveLength(2);
    expect(added.join('\n')).not.toContain('Use pnpm');
    expect(readInstructionsDecisions(sandbox.root).declined).toEqual([PNPM_ID]);
  });

  it('declines only the marker ids that a trusted login wrote on a closed PR', async () => {
    await writeMemory(sandbox.root, [directiveFixture(RULE_TESTS, TESTS_ID), directiveFixture(RULE_PNPM, PNPM_ID)]);
    sandbox.setGh('closed.json', closedPrs(NO_BRANCH_SHA));
    sandbox.setGh(
      'view-7.json',
      JSON.stringify({
        comments: [
          {
            author: { login: 'github-actions' },
            body: 'Recorded.\n<!-- omc-instructions:declined dir-1a2b3c4d,note-deadbeef -->',
          },
          { author: { login: 'mallory' }, body: '<!-- omc-instructions:declined dir-aaaaaaaa -->' },
        ],
      }),
    );
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(readInstructionsDecisions(sandbox.root).declined).toEqual(['dir-1a2b3c4d', 'note-deadbeef']);
    expect(existsSync(decisionsPath(sandbox.root))).toBe(true);
    const added = logger.logs.filter((line) => line.startsWith('+- '));
    expect(added.join('\n')).toContain('Run the tests');
    expect(added.join('\n')).not.toContain('Use pnpm');
  });

  it('keeps the rules of a closed PR declined while its branch is left as it is', async () => {
    await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, PNPM_ID), directiveFixture(RULE_TESTS, TESTS_ID)], [noteFixture(NOTE_STYLE)]);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    // The reviewer closed the PR without touching the branch: every rule line it added is still on the branch.
    sandbox.setGh('closed.json', closedPrs(tip));
    sandbox.setGh('view-7.json', declineComment([PNPM_ID, TESTS_ID, NOTE_ID]));
    const callsBefore = sandbox.ghCalls().length;
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(logger.logs.join('\n')).toMatch(/Nothing to change/);
    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(tip);
    expect(sandbox.ghCalls().slice(callsBefore).some((call) => call.startsWith('pr create '))).toBe(false);
    expect(readInstructionsDecisions(sandbox.root).declined).toEqual([PNPM_ID, TESTS_ID, NOTE_ID]);
    const planLogs = captureLogger();
    expect(await instructionsPlanCommand({ cwd: sandbox.root }, planLogs)).toBe(0);
    expect(planLogs.logs.join('\n')).toMatch(/No change to AGENTS.md/);
  });

  it('accepts a rule declined by a closed PR once a person writes its line on the branch again', async () => {
    await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, PNPM_ID), directiveFixture(RULE_TESTS, TESTS_ID)]);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    sandbox.setGh('closed.json', closedPrs(tip));
    sandbox.setGh('view-7.json', declineComment([TESTS_ID]));
    humanCommit(sandbox, (text) => withoutLine(text, TESTS_ID), 'Remove the tests rule');
    humanCommit(
      sandbox,
      (text) => text.replace('<!-- omc:instructions:end -->', `- ${RULE_TESTS} <!-- omc:${TESTS_ID} -->\n<!-- omc:instructions:end -->`),
      'Put the tests rule back',
    );
    const logger = captureLogger();

    expect(await instructionsPlanCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(readInstructionsDecisions(sandbox.root).declined).toEqual([]);
    expect(logger.logs.filter((line) => line.startsWith('+- ')).join('\n')).toContain(RULE_TESTS);
  });

  it('accepts a declined rule whose line is merged into the file, even after its branch is deleted', async () => {
    await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, PNPM_ID)]);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    sandbox.setGh('closed.json', closedPrs(tip));
    sandbox.setGh('view-7.json', declineComment([PNPM_ID]));
    // A person merges the PR: the rule line lands on main, and the branch is deleted.
    writeFileSync(
      join(sandbox.root, 'AGENTS.md'),
      `# Project\n\nKeep the build green.\n${INSTRUCTIONS_START}\n- ${RULE_PNPM} <!-- omc:${PNPM_ID} -->\n${INSTRUCTIONS_END}\n`,
    );
    git(sandbox.root, ['commit', '--quiet', '-am', 'Merge the rules PR']);
    git(sandbox.root, ['push', '--quiet', 'origin', 'main']);
    git(sandbox.origin, ['update-ref', '-d', `refs/heads/${INSTRUCTIONS_BRANCH}`]);
    const logger = captureLogger();

    expect(await instructionsPlanCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(git(sandbox.origin, ['branch', '--list', INSTRUCTIONS_BRANCH])).toBe('');
    expect(readInstructionsDecisions(sandbox.root).declined).toEqual([]);
    expect(logger.logs.join('\n')).toMatch(/No change to AGENTS.md/);
  });

  it('keeps the decisions in the omc state dir when OMC_STATE_DIR is set, not in the repository', async () => {
    const stateDir = join(sandbox.base, 'central-state');
    process.env.OMC_STATE_DIR = stateDir;
    await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, PNPM_ID)]);
    sandbox.setGh('closed.json', closedPrs(NO_BRANCH_SHA));
    sandbox.setGh('view-7.json', JSON.stringify({ comments: [{ author: { login: 'github-actions' }, body: '<!-- omc-instructions:declined dir-1a2b3c4d -->' }] }));

    expect(await instructionsPlanCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);

    expect(decisionsPath(sandbox.root).startsWith(stateDir)).toBe(true);
    expect(decisionsPath(sandbox.root).startsWith(sandbox.root)).toBe(false);
    expect(readInstructionsDecisions(sandbox.root).declined).toEqual([PNPM_ID]);
  });

  it('keeps the declines of each repository of a workspace apart', async () => {
    // omc ignores a workspace marker inside the temporary directory, so the workspace lies under the working directory.
    const parent = mkdtempSync(join(process.cwd(), 'omc-instructions-workspace-'));
    try {
      sandbox.cleanup();
      sandbox = createSandbox(parent);
      // The marker makes the parent directory the workspace: both repositories share its .omc.
      writeFileSync(join(sandbox.base, '.omc-workspace'), '{}\n');
      await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, PNPM_ID), directiveFixture(RULE_TESTS, TESTS_ID)]);
      expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
      humanCommit(sandbox, (text) => withoutLine(text, PNPM_ID), 'Remove the pnpm rule');
      expect(await instructionsPlanCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
      expect(readInstructionsDecisions(sandbox.root).declined).toEqual([PNPM_ID]);

      // A second repository of the same workspace: its own origin, no branch and no closed PR, the same memory.
      const sibling = join(sandbox.base, 'sibling');
      const siblingOrigin = join(sandbox.base, 'sibling-origin.git');
      git(sandbox.base, ['init', '--bare', '--quiet', '-b', 'main', siblingOrigin]);
      git(sandbox.base, ['init', '--quiet', '-b', 'main', sibling]);
      git(sibling, ['remote', 'add', 'origin', siblingOrigin]);
      writeFileSync(join(sibling, 'AGENTS.md'), '# Sibling\n\nKeep the build green.\n');
      git(sibling, ['add', 'AGENTS.md']);
      git(sibling, ['commit', '--quiet', '-m', 'Initial commit']);
      git(sibling, ['push', '--quiet', '-u', 'origin', 'main']);
      await writeMemory(sibling, [directiveFixture(RULE_PNPM, PNPM_ID), directiveFixture(RULE_TESTS, TESTS_ID)]);
      const logger = captureLogger();

      expect(await instructionsPlanCommand({ cwd: sibling }, logger)).toBe(0);

      expect(logger.logs.filter((line) => line.startsWith('+- ')).join('\n')).toContain(RULE_PNPM);
      expect(readInstructionsDecisions(sibling).declined).toEqual([]);
      // Both repositories must write into the same workspace .omc; a repository of its own would make the test pass vacuously.
      expect(dirname(decisionsPath(sibling))).toBe(dirname(decisionsPath(sandbox.root)));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('keeps one decisions file for the main worktree and a linked worktree', () => {
    const linked = join(sandbox.base, 'linked');
    git(sandbox.root, ['worktree', 'add', '-q', '--detach', linked]);

    expect(decisionsPath(linked)).toBe(decisionsPath(sandbox.root));
    writeInstructionsDecisions(linked, { declined: [PNPM_ID], removed: [] });
    expect(readInstructionsDecisions(sandbox.root).declined).toEqual([PNPM_ID]);
    writeInstructionsDecisions(sandbox.root, { declined: [PNPM_ID, TESTS_ID], removed: [] });
    expect(readInstructionsDecisions(linked).declined).toEqual([PNPM_ID, TESTS_ID]);
  });

  it('keeps the decisions of two repositories in separate files', () => {
    const other = join(sandbox.base, 'other');
    mkdirSync(other, { recursive: true });
    git(other, ['init', '--quiet', '-b', 'main']);

    expect(decisionsPath(other)).not.toBe(decisionsPath(sandbox.root));
    writeInstructionsDecisions(sandbox.root, { declined: [PNPM_ID], removed: [] });
    expect(readInstructionsDecisions(other)).toEqual({ declined: [], removed: [] });
  });

  it('stores the decisions of a directory outside git', () => {
    const plain = join(sandbox.base, 'plain');
    mkdirSync(plain, { recursive: true });

    writeInstructionsDecisions(plain, { declined: [TESTS_ID], removed: [PNPM_ID] });

    expect(readInstructionsDecisions(plain)).toEqual({ declined: [TESTS_ID], removed: [PNPM_ID] });
  });

  it('asks gh for up to 1000 PRs of the instruction branch', () => {
    expect(listPrs(sandbox.root, 'open')).toEqual([]);

    expect(sandbox.ghCalls().some((call) => call.startsWith('pr list ') && call.includes('--limit 1000'))).toBe(true);
  });

  it('exits 1 and proposes nothing when the decisions file is not valid JSON', async () => {
    await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, PNPM_ID)]);
    mkdirSync(dirname(decisionsPath(sandbox.root)), { recursive: true });
    writeFileSync(decisionsPath(sandbox.root), '{not json');
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(1);
    expect(logger.logs.join('\n')).not.toContain('Use pnpm');
  });
});
