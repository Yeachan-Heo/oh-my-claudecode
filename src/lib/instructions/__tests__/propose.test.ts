import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'fs';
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

async function seedMemory(sandbox: Sandbox): Promise<void> {
  await writeMemory(
    sandbox.root,
    [directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'), directiveFixture(RULE_TESTS, 'dir-aaaaaaaa')],
    [noteFixture(NOTE_STYLE)],
  );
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
    sandbox.setGh('open.json', '[{"number":1}]');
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
});
