import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { OPENAI_PROJECT_KEY } from '../../../__tests__/helpers/credential-shapes.js';
import { getRuntimePackageRoot } from '../../../utils/package-dir.js';
import { instructionsInstallWorkflowCommand, instructionsPlanCommand } from '../instructions.js';
import { INSTRUCTIONS_END, INSTRUCTIONS_START } from '../../../lib/instructions/file.js';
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

describe('omc instructions install-workflow', () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
  });

  it('accepts a CRLF copy of the template as up to date and leaves it as it is', () => {
    const template = readFileSync(join(getRuntimePackageRoot(), 'templates', 'github', 'omc-instructions-closed.yml'), 'utf8');
    const crlf = template.replace(/\r?\n/g, '\r\n');
    const target = join(sandbox.root, '.github', 'workflows', 'omc-instructions-closed.yml');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, crlf);
    const logger = captureLogger();

    const code = instructionsInstallWorkflowCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.join('\n')).toMatch(/up to date/);
    expect(readFileSync(target, 'utf8')).toBe(crlf);
  });
});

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

  it('refuses to clear a rules block with exit 2 when memory holds no directive and no manual note', async () => {
    const block = `# Project\n\n<!-- omc:instructions:start -->\n- ${RULE_PNPM} <!-- omc:dir-1a2b3c4d -->\n<!-- omc:instructions:end -->\n`;
    writeFileSync(join(sandbox.root, 'AGENTS.md'), block);
    await writeMemory(sandbox.root, []);
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(2);
    expect(logger.errors.join('\n')).toMatch(/project memory holds no directive/);
    expect(readFileSync(join(sandbox.root, 'AGENTS.md'), 'utf8')).toBe(block);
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

  it.each([
    ['- ', OPENAI_PROJECT_KEY.value],
    ...['- ', '-  ', '  - ', '* ', '1. ', ''].map((bullet) => [bullet, 'token=examplevalue']),
  ])('masks a secret in the old line of a rule that it replaces: %j%s', async (bullet, secret) => {
    await writeMemory(sandbox.root, [directiveFixture(`${secret} is the key`, 'dir-1a2b3c4d')], []);
    const block = [INSTRUCTIONS_START, `${bullet}${secret} is the key <!-- omc:dir-1a2b3c4d -->`, INSTRUCTIONS_END, ''].join('\n');
    writeFileSync(join(sandbox.root, 'AGENTS.md'), block);
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    expect(code).toBe(0);
    expect(logger.logs.some((line) => line.startsWith(`-${bullet}`))).toBe(true);
    expect(logger.logs.join('\n')).not.toContain(secret);
  });

  it.each(['', '1'])('refuses a rule with a private key after a token name with exit 3 (OMC_REDACT_KEY_SHAPES=%s)', async (shapes) => {
    vi.stubEnv('OMC_REDACT_KEY_SHAPES', shapes);
    const key = 'a'.repeat(64);
    await writeMemory(sandbox.root, [directiveFixture(`SIGNING_TOKEN=-----BEGIN ${'PRIVATE'} KEY----- ${key}`, 'dir-1a2b3c4d')], []);
    const logger = captureLogger();

    const code = await instructionsPlanCommand({ cwd: sandbox.root }, logger);

    vi.unstubAllEnvs();
    expect(code).toBe(3);
    expect([...logger.logs, ...logger.errors].join('\n')).not.toContain(key);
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
