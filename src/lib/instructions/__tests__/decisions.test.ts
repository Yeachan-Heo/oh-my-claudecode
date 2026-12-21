import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { instructionsPlanCommand, instructionsProposeCommand } from '../../../cli/commands/instructions.js';
import { addDeclined, readInstructionsDecisions, updateDeclinedFromReview } from '../decisions.js';
import {
  captureLogger,
  createSandbox,
  directiveFixture,
  humanCommit,
  NOTE_STYLE,
  noteFixture,
  RULE_PNPM,
  RULE_TESTS,
  type Sandbox,
  writeMemory,
} from './helpers.js';

describe('reviewer decisions', () => {
  it('declines a rule its line was removed from the PR', () => {
    expect(updateDeclinedFromReview([], ['dir-a', 'dir-b', 'dir-c'], ['dir-a', 'dir-c'])).toEqual(['dir-b']);
  });

  it('keeps earlier declines for rules that are still absent', () => {
    expect(updateDeclinedFromReview(['dir-old'], ['dir-a'], ['dir-a'])).toEqual(['dir-old']);
  });

  it('accepts a declined rule again when its line is restored', () => {
    expect(updateDeclinedFromReview(['dir-b'], ['dir-a', 'dir-b'], ['dir-a', 'dir-b'])).toEqual([]);
  });

  it('adds ids once and in order', () => {
    expect(addDeclined(['dir-b'], ['note-x', 'dir-b', 'dir-a'])).toEqual(['dir-a', 'dir-b', 'note-x']);
  });
});

describe('omc instructions decisions from the PR', () => {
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
      [directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'), directiveFixture(RULE_TESTS, 'dir-aaaaaaaa')],
      [noteFixture(NOTE_STYLE)],
    );
    expect(await instructionsProposeCommand({ cwd: sandbox.root }, captureLogger())).toBe(0);
    humanCommit(sandbox, (text) => text.split('\n').filter((line) => !line.includes('Use pnpm')).join('\n'), 'Drop a rule');
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    const added = logger.logs.filter((line) => line.startsWith('+- '));
    expect(added).toHaveLength(2);
    expect(added.join('\n')).not.toContain('Use pnpm');
    expect(readInstructionsDecisions(sandbox.root).declined).toEqual(['dir-1a2b3c4d']);
  });

  it('declines only the marker ids that a trusted login wrote on a closed PR', async () => {
    await writeMemory(sandbox.root, [directiveFixture(RULE_TESTS, 'dir-aaaaaaaa'), directiveFixture(RULE_PNPM, 'dir-1a2b3c4d')]);
    sandbox.setGh('closed.json', '[{"number":7}]');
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
    const added = logger.logs.filter((line) => line.startsWith('+- '));
    expect(added.join('\n')).toContain('Run the tests');
    expect(added.join('\n')).not.toContain('Use pnpm');
  });

  it('exits 1 and proposes nothing when the decisions file is not valid JSON', async () => {
    await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, 'dir-1a2b3c4d')]);
    mkdirSync(join(sandbox.root, '.omc'), { recursive: true });
    writeFileSync(join(sandbox.root, '.omc', 'instructions-decisions.json'), '{not json');
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(1);
    expect(logger.logs.join('\n')).not.toContain('Use pnpm');
  });
});
