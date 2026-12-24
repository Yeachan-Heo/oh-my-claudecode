import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { instructionsPlanCommand } from '../instructions.js';
import {
  captureLogger,
  createSandbox,
  directiveFixture,
  NOTE_STYLE,
  RULE_PNPM,
  RULE_TESTS,
  noteFixture,
  writeMemory,
  type Sandbox,
} from '../../../lib/instructions/__tests__/helpers.js';

describe('omc instructions plan', () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
  });

  it('exits 2 and writes nothing while the switch is off', async () => {
    delete process.env.OMC_INSTRUCTIONS;
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(2);
    expect(logger.errors.join('\n')).toContain('OMC_INSTRUCTIONS=1');
  });

  it('prints the planned block of two directives and a note as three added lines, without writing', async () => {
    await writeMemory(
      sandbox.root,
      [directiveFixture(RULE_PNPM, 'dir-1a2b3c4d'), directiveFixture(RULE_TESTS, 'dir-aaaaaaaa')],
      [noteFixture(NOTE_STYLE)],
    );
    const before = readFileSync(join(sandbox.root, 'AGENTS.md'), 'utf8');
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    const added = logger.logs.filter((line) => line.startsWith('+- '));
    expect(added).toHaveLength(3);
    expect(added[0]).toContain('<!-- omc:dir-1a2b3c4d -->');
    expect(readFileSync(join(sandbox.root, 'AGENTS.md'), 'utf8')).toBe(before);
  });

  it('refuses a file with a private key block with exit 3 and writes nothing', async () => {
    const keyFile = '# Keys\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n';
    writeFileSync(join(sandbox.root, 'AGENTS.md'), keyFile);
    await writeMemory(sandbox.root, [directiveFixture(RULE_PNPM, 'dir-1a2b3c4d')]);
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(3);
    expect(readFileSync(join(sandbox.root, 'AGENTS.md'), 'utf8')).toBe(keyFile);
  });

  it('masks a GitHub token in a directive before it reaches the output', async () => {
    const token = `ghp_${'b'.repeat(36)}`;
    await writeMemory(sandbox.root, [directiveFixture(`Use ${token} in CI`, 'dir-1a2b3c4d')]);
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    const output = logger.logs.join('\n');
    expect(output).toContain('ghp_****');
    expect(output).not.toContain(token);
  });

  it('exits 2 outside a git repository', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-instructions-nogit-')));
    const logger = captureLogger();
    try {
      const code = await instructionsPlanCommand({ cwd: dir }, logger);
      expect(code).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
