import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { instructionsProposeCommand } from '../../../cli/commands/instructions.js';
import { decisionsPath } from '../decisions.js';
import { getMemoryPath } from '../../../hooks/project-memory/storage.js';
import {
  BOT_EMAIL,
  captureLogger,
  createSandbox,
  directiveFixture,
  git,
  humanCommit,
  humanEdit,
  INSTRUCTIONS_BRANCH,
  NOTE_STYLE,
  noteFixture,
  personPushesFirst,
  RULE_PNPM,
  RULE_TESTS,
  type Sandbox,
  writeMemory,
} from './helpers.js';

const RULE_LINT = 'Run lint before push';
const CLOSED_PR = '[{"number":1,"isCrossRepository":false,"headRefOid":"1111111111111111111111111111111111111111"}]';

async function seedMemory(sandbox: Sandbox): Promise<void> {
  await writeMemory(
    sandbox.root,
    [directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'), directiveFixture(RULE_TESTS, 'dir-aaaaaaaa')],
    [noteFixture(NOTE_STYLE)],
  );
}

/** The memory after the pnpm rule was removed on the branch and a lint rule was added. */
async function seedMemoryWithLint(sandbox: Sandbox): Promise<void> {
  await writeMemory(
    sandbox.root,
    [
      directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'),
      directiveFixture(RULE_TESTS, 'dir-aaaaaaaa'),
      directiveFixture(RULE_LINT, 'dir-bbbbbbbb'),
    ],
    [noteFixture(NOTE_STYLE)],
  );
}

/** Removes the pnpm rule line, as a reviewer does to decline it. */
function dropPnpm(text: string): string {
  return text.split('\n').filter((line) => !line.includes('Use pnpm')).join('\n');
}

/** Commits a change to AGENTS.md on main as a person and pushes it. */
function pushMain(sandbox: Sandbox, content: string | Buffer, message: string): void {
  writeFileSync(join(sandbox.root, 'AGENTS.md'), content);
  git(sandbox.root, ['commit', '--quiet', '-am', message]);
  git(sandbox.root, ['push', '--quiet', 'origin', 'main']);
}

// The fake gh is a POSIX shell script. On Windows spawnSync('gh') does not run it, so the suite is skipped there.
describe.skipIf(process.platform === 'win32')('omc instructions propose', () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
  });

  it('pushes one bot commit with the trailer and opens the PR', async () => {
    await seedMemory(sandbox);
    const mainSha = git(sandbox.origin, ['rev-parse', 'main']);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.errors).toEqual([]);
    expect(git(sandbox.origin, ['rev-list', '--count', `main..${INSTRUCTIONS_BRANCH}`])).toBe('1');
    expect(git(sandbox.origin, ['log', '-1', '--format=%ae', INSTRUCTIONS_BRANCH])).toBe(BOT_EMAIL);
    expect(git(sandbox.origin, ['log', '-1', '--format=%B', INSTRUCTIONS_BRANCH])).toContain(
      `OMC-Instructions: plan ${mainSha}`,
    );
    const onBranch = git(sandbox.origin, ['show', `${INSTRUCTIONS_BRANCH}:AGENTS.md`]);
    expect(onBranch).toContain('Keep the build green.');
    expect(onBranch).toContain('- Use pnpm, not npm <!-- omc:dir-1a2b3c4d -->');
    expect(onBranch).toContain('<!-- omc:note-');
    expect(sandbox.ghCalls().some((call) => call.startsWith('pr create ') && call.includes(`--head ${INSTRUCTIONS_BRANCH}`))).toBe(true);
  });

  it('leaves the branch alone when nothing changed while its PR is open', async () => {
    await seedMemory(sandbox);
    await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger());
    sandbox.setGh('open.json', '[{"number":1,"isCrossRepository":false,"headRefOid":"1111111111111111111111111111111111111111"}]');
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/Nothing to change/);
    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(tip);
  });

  it('does not touch the branch after a person committed to it while the PR is open, and comments once', async () => {
    await seedMemory(sandbox);
    await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger());
    humanCommit(sandbox, dropPnpm, 'Drop a rule');
    sandbox.setGh('open.json', '[{"number":1,"isCrossRepository":false,"headRefOid":"1111111111111111111111111111111111111111"}]');
    const tipAfterPerson = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    const logger = captureLogger();

    const first = await instructionsProposeCommand({ cwd: sandbox.root }, logger);
    // The PR now carries the hands-off comment (the fake gh does not keep comments it is sent).
    sandbox.setGh('view-1.json', JSON.stringify({ comments: [{ author: { login: 'owner' }, body: '<!-- omc-instructions:hands-off -->' }] }));
    const second = await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger());

    expect(first).toBe(0);
    expect(second).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/someone else/);
    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(tipAfterPerson);
    const comments = sandbox.ghCalls().filter((call) => call.startsWith('pr comment 1 '));
    expect(comments).toHaveLength(1);
    expect(sandbox.ghCalls().join('\n')).toContain('<!-- omc-instructions:hands-off -->');
  });

  it('exits 2 and pushes nothing when the project memory is missing, so the rules block is kept', async () => {
    pushMain(
      sandbox,
      `# Project\n\n<!-- omc:instructions:start -->\n- ${RULE_PNPM} <!-- omc:dir-1a2b3c4d -->\n<!-- omc:instructions:end -->\n`,
      'Accept the pnpm rule',
    );
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(2);

    expect(logger.errors.join('\n')).toMatch(/project memory is missing or unreadable/);
    expect(git(sandbox.origin, ['branch', '--list', INSTRUCTIONS_BRANCH])).toBe('');
    expect(sandbox.ghCalls().some((call) => call.startsWith('pr create '))).toBe(false);
  });

  it('exits 2 and pushes nothing when the project memory is unreadable', async () => {
    pushMain(
      sandbox,
      `# Project\n\n<!-- omc:instructions:start -->\n- ${RULE_PNPM} <!-- omc:dir-1a2b3c4d -->\n<!-- omc:instructions:end -->\n`,
      'Accept the pnpm rule',
    );
    await seedMemory(sandbox);
    writeFileSync(getMemoryPath(sandbox.root), '{not json');
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(2);

    expect(logger.errors.join('\n')).toMatch(/project memory is missing or unreadable/);
    expect(git(sandbox.origin, ['branch', '--list', INSTRUCTIONS_BRANCH])).toBe('');
  });

  it('exits 2 when there is no origin to push to', async () => {
    await seedMemory(sandbox);
    git(sandbox.root, ['remote', 'remove', 'origin']);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(2);
    expect(logger.errors.join('\n')).toMatch(/origin/);
    expect(existsSync(decisionsPath(sandbox.root))).toBe(false);
  });

  it('starts fresh from the base when the PR was closed after a person committed', async () => {
    await seedMemory(sandbox);
    await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger());
    humanCommit(sandbox, dropPnpm, 'Drop a rule');
    sandbox.setGh('closed.json', CLOSED_PR);
    await seedMemoryWithLint(sandbox);
    const mainSha = git(sandbox.origin, ['rev-parse', 'main']);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/Pushed omc\/instructions/);
    expect(git(sandbox.origin, ['rev-parse', `${INSTRUCTIONS_BRANCH}^`])).toBe(mainSha);
    expect(git(sandbox.origin, ['rev-list', '--count', `main..${INSTRUCTIONS_BRANCH}`])).toBe('1');
    const onBranch = git(sandbox.origin, ['show', `${INSTRUCTIONS_BRANCH}:AGENTS.md`]);
    expect(onBranch).toContain(`- ${RULE_LINT} <!-- omc:dir-bbbbbbbb -->`);
    expect(onBranch).not.toContain('Use pnpm');
  });

  it('starts fresh from the base when the PR was squash-merged after a person committed', async () => {
    await seedMemory(sandbox);
    await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger());
    humanCommit(sandbox, dropPnpm, 'Drop a rule');
    // The squash merge puts the branch's text on main as one new commit; the branch is not an ancestor of main.
    pushMain(sandbox, git(sandbox.origin, ['show', `${INSTRUCTIONS_BRANCH}:AGENTS.md`]), 'Squash-merge the rules PR');
    sandbox.setGh('closed.json', CLOSED_PR);
    await seedMemoryWithLint(sandbox);
    const mainSha = git(sandbox.origin, ['rev-parse', 'main']);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/Pushed omc\/instructions/);
    expect(git(sandbox.origin, ['rev-parse', `${INSTRUCTIONS_BRANCH}^`])).toBe(mainSha);
    expect(git(sandbox.origin, ['rev-list', '--count', `main..${INSTRUCTIONS_BRANCH}`])).toBe('1');
    const onBranch = git(sandbox.origin, ['show', `${INSTRUCTIONS_BRANCH}:AGENTS.md`]);
    expect(onBranch).toContain(`- ${RULE_LINT} <!-- omc:dir-bbbbbbbb -->`);
    expect(onBranch).not.toContain('Use pnpm');
  });

  it('fails without overwriting when the remote moved after the read', async () => {
    await seedMemory(sandbox);
    await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger());
    humanCommit(sandbox, dropPnpm, 'Drop a rule');
    sandbox.setGh('closed.json', CLOSED_PR);
    await seedMemoryWithLint(sandbox);
    // A second person commit, pushed to a side ref so its object is on origin, lands on the branch after propose
    // has read it and before propose pushes.
    const personTip = humanEdit(
      sandbox,
      (text) => text.replace('Keep the build green.', 'Keep the build green. Ask before merging.'),
      'human-next',
      'Second person commit',
    );
    const callsBefore = sandbox.ghCalls().length;
    const logger = captureLogger();

    const code = await personPushesFirst(sandbox, personTip, () => instructionsProposeCommand({ cwd: sandbox.root }, logger));

    expect(code).toBe(1);
    expect(logger.errors.join('\n')).toMatch(/git push failed/);
    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(personTip);
    expect(sandbox.ghCalls().slice(callsBefore).some((call) => call.startsWith('pr create '))).toBe(false);
  });

  it('pushes nothing and opens no PR when the proposal was closed and the rules are gone', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    sandbox.setGh('closed.json', CLOSED_PR);
    await writeMemory(sandbox.root, []);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/Nothing to change/);
    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(tip);
    expect(sandbox.ghCalls().filter((call) => call.startsWith('pr create '))).toHaveLength(1);
  });

  it('opens the PR on the next run when the branch was pushed but PR creation failed', async () => {
    await seedMemory(sandbox);
    sandbox.failNextPrCreate();
    const failed = captureLogger();
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, failed)).toBe(1);
    expect(failed.errors.join('\n')).toMatch(/gh pr create failed/);
    const pushed = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    const callsBefore = sandbox.ghCalls().length;
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(pushed);
    expect(logger.logs.join('\n')).not.toMatch(/Nothing to change/);
    expect(logger.logs.join('\n')).toMatch(/Opened a PR/);
    expect(sandbox.ghCalls().slice(callsBefore).filter((call) => call.startsWith('pr create '))).toHaveLength(1);
  });

  it('ignores an open PR from a fork that uses the same branch name', async () => {
    await seedMemory(sandbox);
    sandbox.setGh('open.json', '[{"number":9,"isCrossRepository":true,"headRefOid":"2222222222222222222222222222222222222222"}]');

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);

    const calls = sandbox.ghCalls();
    expect(calls.some((call) => call.startsWith('pr create '))).toBe(true);
    expect(calls.some((call) => call.startsWith('pr edit 9 ') || call.startsWith('pr comment 9 '))).toBe(false);
  });

  it('marks in the PR only the rules it adds, not the rules the base file already holds', async () => {
    pushMain(
      sandbox,
      `# Project\n\nKeep the build green.\n\n<!-- omc:instructions:start -->\n- ${RULE_PNPM} <!-- omc:dir-1a2b3c4d -->\n<!-- omc:instructions:end -->\n`,
      'Accept the pnpm rule',
    );
    await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'), directiveFixture(RULE_TESTS, 'dir-aaaaaaaa')]);

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);

    const calls = sandbox.ghCalls().join('\n');
    expect(calls).toContain('<!-- omc-instructions:rules dir-aaaaaaaa -->');
    expect(calls).not.toMatch(/omc-instructions:rules[^\n]*dir-1a2b3c4d/);
  });

  it('refuses a base file that is not UTF-8 with exit 3, and pushes nothing', async () => {
    pushMain(sandbox, Buffer.from([0x23, 0x20, 0x50, 0xf3, 0x0a]), 'Latin-1 file');
    await seedMemory(sandbox);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(3);
    expect(logger.errors.join('\n')).toMatch(/not UTF-8/);
    expect(git(sandbox.origin, ['branch', '--list', INSTRUCTIONS_BRANCH])).toBe('');
    expect(sandbox.ghCalls().some((call) => /^pr (create|edit|comment) /.test(call))).toBe(false);
  });

  it('refuses to clear a rules block on the base when memory has no directive and no manual note, and pushes nothing', async () => {
    pushMain(
      sandbox,
      `# Project\n\n<!-- omc:instructions:start -->\n- ${RULE_PNPM} <!-- omc:dir-1a2b3c4d -->\n<!-- omc:instructions:end -->\n`,
      'Accept the pnpm rule',
    );
    await writeMemory(sandbox.root, []);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(2);
    expect(logger.errors.join('\n')).toMatch(/project memory holds no directive/);
    expect(git(sandbox.origin, ['branch', '--list', INSTRUCTIONS_BRANCH])).toBe('');
    expect(sandbox.ghCalls().some((call) => /^pr (create|edit|comment) /.test(call))).toBe(false);
  });

  it('clears the base block once every directive in memory has expired', async () => {
    pushMain(
      sandbox,
      `# Project\n\n<!-- omc:instructions:start -->\n- ${RULE_PNPM} <!-- omc:dir-1a2b3c4d -->\n<!-- omc:instructions:end -->\n`,
      'Accept the pnpm rule',
    );
    await writeMemory(sandbox.root, [{ ...directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'), expiresAt: 1 }]);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/Opened a PR|Pushed/);
    expect(git(sandbox.origin, ['branch', '--list', INSTRUCTIONS_BRANCH])).not.toBe('');
  });

  it('updates the body of the open PR instead of opening another one', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    sandbox.setGh('open.json', '[{"number":1,"isCrossRepository":false,"headRefOid":"1111111111111111111111111111111111111111"}]');
    await seedMemoryWithLint(sandbox);
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(logger.logs.join('\n')).toMatch(/updated PR #1/);
    const calls = sandbox.ghCalls();
    expect(calls.filter((call) => call.startsWith('pr create '))).toHaveLength(1);
    expect(calls.some((call) => call.startsWith('pr edit 1 '))).toBe(true);
  });

  it('starts from the base once the branch is merged into it, and proposes only what is new', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    // The PR was merged with a merge commit: main now contains the branch.
    git(sandbox.origin, ['update-ref', 'refs/heads/main', `refs/heads/${INSTRUCTIONS_BRANCH}`]);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    await seedMemoryWithLint(sandbox);
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(logger.logs.join('\n')).toMatch(/Pushed omc\/instructions/);
    expect(git(sandbox.origin, ['rev-list', '--count', `main..${INSTRUCTIONS_BRANCH}`])).toBe('1');
  });

  it('builds the rules on the base as it is now, when the base moved after the last proposal', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    pushMain(sandbox, '# Project\n\nKeep the build green.\nTeam note: release on Fridays.\n', 'Team note');
    await seedMemoryWithLint(sandbox);

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);

    const onBranch = git(sandbox.origin, ['show', `${INSTRUCTIONS_BRANCH}:AGENTS.md`]);
    expect(onBranch).toContain('Team note: release on Fridays.');
    expect(onBranch).toContain(`- ${RULE_LINT} <!-- omc:dir-bbbbbbbb -->`);
  });

  it('does not reopen a closed PR for the same branch head when no decline was recorded', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    sandbox.setGh('closed.json', `[{"number":1,"isCrossRepository":false,"headRefOid":"${tip}"}]`);
    const callsBefore = sandbox.ghCalls().length;
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(logger.logs.join('\n')).toMatch(/Nothing to change/);
    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(tip);
    expect(sandbox.ghCalls().slice(callsBefore).some((call) => call.startsWith('pr create '))).toBe(false);
  });

  it('starts the branch again from the base after a bot-only PR was closed, when the rules changed', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    const mainSha = git(sandbox.origin, ['rev-parse', 'main']);
    sandbox.setGh('closed.json', `[{"number":1,"isCrossRepository":false,"headRefOid":"${tip}"}]`);
    await seedMemoryWithLint(sandbox);
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(logger.logs.join('\n')).toMatch(/Pushed omc\/instructions/);
    expect(git(sandbox.origin, ['rev-parse', `${INSTRUCTIONS_BRANCH}^`])).toBe(mainSha);
    expect(git(sandbox.origin, ['rev-list', '--count', `main..${INSTRUCTIONS_BRANCH}`])).toBe('1');
    expect(git(sandbox.origin, ['show', `${INSTRUCTIONS_BRANCH}:AGENTS.md`])).toContain(`- ${RULE_LINT} <!-- omc:dir-bbbbbbbb -->`);
  });
});
