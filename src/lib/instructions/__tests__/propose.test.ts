import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { instructionsProposeCommand } from '../../../cli/commands/instructions.js';
import {
  BOT_EMAIL,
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

const RULE_LINT = 'Run lint before push';

async function seedMemory(sandbox: Sandbox): Promise<void> {
  await writeMemory(
    sandbox.root,
    [directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'), directiveFixture(RULE_TESTS, 'dir-aaaaaaaa')],
    [noteFixture(NOTE_STYLE)],
  );
}

/** Commits a change to AGENTS.md on main as a person and pushes it. */
function pushMain(sandbox: Sandbox, content: string | Buffer, message: string): void {
  writeFileSync(join(sandbox.root, 'AGENTS.md'), content);
  git(sandbox.root, ['commit', '--quiet', '-am', message]);
  git(sandbox.root, ['push', '--quiet', 'origin', 'main']);
}

describe('omc instructions propose', () => {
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

  it('leaves the branch alone when nothing changed', async () => {
    await seedMemory(sandbox);
    await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger());
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/Nothing to change/);
    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(tip);
  });

  it('does not touch the branch after a person committed to it, and comments once', async () => {
    await seedMemory(sandbox);
    await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger());
    humanCommit(sandbox, (text) => text.split('\n').filter((line) => !line.includes('Use pnpm')).join('\n'), 'Drop a rule');
    sandbox.setGh('open.json', '[{"number":1,"isCrossRepository":false}]');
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
  });

  it('exits 2 when there is no origin to push to', async () => {
    await seedMemory(sandbox);
    git(sandbox.root, ['remote', 'remove', 'origin']);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(2);
    expect(logger.errors.join('\n')).toMatch(/origin/);
    expect(existsSync(join(sandbox.root, '.omc', 'instructions-decisions.json'))).toBe(false);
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

  it('pushes nothing and opens no PR when the proposal was closed and the rules are gone', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    const tip = git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH]);
    sandbox.setGh('closed.json', '[{"number":1,"isCrossRepository":false}]');
    await writeMemory(sandbox.root, []);
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/Nothing to change/);
    expect(git(sandbox.origin, ['rev-parse', INSTRUCTIONS_BRANCH])).toBe(tip);
    expect(sandbox.ghCalls().filter((call) => call.startsWith('pr create '))).toHaveLength(1);
  });

  it('says how to start again when a person committed and no PR is open', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    humanCommit(sandbox, (text) => text.split('\n').filter((line) => !line.includes('Use pnpm')).join('\n'), 'Drop a rule');
    sandbox.setGh('closed.json', '[{"number":1,"isCrossRepository":false}]');
    const logger = captureLogger();

    const code = await instructionsProposeCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/someone else and no open PR/);
    expect(logger.logs.join('\n')).toMatch(/Delete omc\/instructions on origin/);
    expect(sandbox.ghCalls().some((call) => call.startsWith('pr comment '))).toBe(false);
  });

  it('ignores an open PR from a fork that uses the same branch name', async () => {
    await seedMemory(sandbox);
    sandbox.setGh('open.json', '[{"number":9,"isCrossRepository":true}]');

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);

    const calls = sandbox.ghCalls();
    expect(calls.some((call) => call.startsWith('pr create '))).toBe(true);
    expect(calls.some((call) => call.startsWith('pr edit 9 ') || call.startsWith('pr comment 9 '))).toBe(false);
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

  it('updates the body of the open PR instead of opening another one', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    sandbox.setGh('open.json', '[{"number":1,"isCrossRepository":false}]');
    await writeMemory(sandbox.root, [
      directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'),
      directiveFixture(RULE_TESTS, 'dir-aaaaaaaa'),
      directiveFixture(RULE_LINT, 'dir-bbbbbbbb'),
    ]);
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
    await writeMemory(sandbox.root, [
      directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'),
      directiveFixture(RULE_TESTS, 'dir-aaaaaaaa'),
      directiveFixture(RULE_LINT, 'dir-bbbbbbbb'),
    ]);
    const logger = captureLogger();

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, logger)).toBe(0);

    expect(logger.logs.join('\n')).toMatch(/Pushed omc\/instructions/);
    expect(git(sandbox.origin, ['rev-list', '--count', `main..${INSTRUCTIONS_BRANCH}`])).toBe('1');
  });

  it('builds the rules on the base as it is now, when the base moved after the last proposal', async () => {
    await seedMemory(sandbox);
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    pushMain(sandbox, '# Project\n\nKeep the build green.\nTeam note: release on Fridays.\n', 'Team note');
    await writeMemory(sandbox.root, [
      directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'),
      directiveFixture(RULE_TESTS, 'dir-aaaaaaaa'),
      directiveFixture(RULE_LINT, 'dir-bbbbbbbb'),
    ]);

    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);

    const onBranch = git(sandbox.origin, ['show', `${INSTRUCTIONS_BRANCH}:AGENTS.md`]);
    expect(onBranch).toContain('Team note: release on Fridays.');
    expect(onBranch).toContain(`- ${RULE_LINT} <!-- omc:dir-bbbbbbbb -->`);
  });
});
