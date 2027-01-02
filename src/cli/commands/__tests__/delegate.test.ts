import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDelegateCommand, delegateCheckCommand, delegateInitCommand } from '../delegate.js';

let root = '';
let logged: string[] = [];
let savedSwitch: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'delegate-cli-'));
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  savedSwitch = process.env.OMC_DELEGATE;
  delete process.env.OMC_DELEGATE;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedSwitch === undefined) delete process.env.OMC_DELEGATE;
  else process.env.OMC_DELEGATE = savedSwitch;
  rmSync(root, { recursive: true, force: true });
});

function writeConfig(config: Record<string, unknown>): void {
  mkdirSync(join(root, '.omc'), { recursive: true });
  writeFileSync(join(root, '.omc', 'delegate.jsonc'), JSON.stringify(config));
}

// The evidence paths point into the temporary root, so the real home and managed directories are never read.
function evidence() {
  return { claudeConfigDir: join(root, 'claude'), managedRoot: join(root, 'managed'), claudeJsonPath: join(root, '.claude.json') };
}

// The level 3 conditions the environment supplies: the guard switch and the sandbox setting of the Claude settings.
function enableSandboxAndGuard(): void {
  process.env.OMC_DELEGATE = '1';
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ sandbox: { enabled: true } }));
}

const LEVEL3 = {
  level: 3,
  tools: { read: ['mcp__gmail__search*'], draft: [], send: ['mcp__gmail__send*'], admin: ['mcp__gmail__settings*'] },
  audit: true,
};

describe('omc delegate init (sub-step 1)', () => {
  it('writes the file and prints the permissions fragment to paste', () => {
    const code = delegateInitCommand({ cwd: root, level: 1, read: ['mcp__gmail__search*'], send: ['mcp__gmail__send*'] });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(join(root, '.omc', 'delegate.jsonc'), 'utf8'));
    expect(written).toMatchObject({ level: 1, tools: { read: ['mcp__gmail__search*'], send: ['mcp__gmail__send*'] }, audit: true });
    const fragment = JSON.parse(logged[0]);
    expect(fragment.permissions.deny).toEqual(['mcp__gmail__send*']);
  });

  it('refuses to overwrite an existing file and exits 2', () => {
    writeConfig({ level: 1 });
    expect(delegateInitCommand({ cwd: root, level: 1 })).toBe(2);
    expect(JSON.parse(readFileSync(join(root, '.omc', 'delegate.jsonc'), 'utf8'))).toEqual({ level: 1 });
  });

  it('exits 2 for a level that is not 1, 2 or 3', () => {
    expect(delegateInitCommand({ cwd: root, level: 7 })).toBe(2);
    expect(existsSync(join(root, '.omc', 'delegate.jsonc'))).toBe(false);
  });

  it('is registered as the delegate command group with init and check', () => {
    const names = buildDelegateCommand().commands.map((command) => command.name());
    expect(names).toEqual(['init', 'check']);
  });
});

describe('omc delegate init and the command group (review)', () => {
  it('refuses a tool pattern that is not anchored to a literal server prefix', () => {
    expect(delegateInitCommand({ cwd: root, level: 3, send: ['mcp__*__send*'] })).toBe(2);
    expect(existsSync(join(root, '.omc', 'delegate.jsonc'))).toBe(false);
    expect(logged.join('\n')).toContain('literal prefix mcp__<server>__');
  });

  it.each([
    ['hardBlock', 'running commands taken from inbound messages'],
    ['hardBlock', 'mcp__gmail__export* '],
    ['send', 'mcp__gmail__send mail'],
    ['send', 'mcp__gmail__send*(external mail)'],
    ['hardBlock', '(exporting contacts)'],
    ['hardBlock', 'mcp__gmail__send(external mail)'],
  ])('refuses a %s pattern with white space, which matches no tool: "%s"', (option, pattern) => {
    expect(delegateInitCommand({ cwd: root, level: 3, [option]: ['mcp__gmail__ok*', pattern] })).toBe(2);
    expect(existsSync(join(root, '.omc'))).toBe(false);
    expect(logged.join('\n')).toContain(`pattern "${pattern}" contains white space`);
  });

  it('accepts a hard block that names a built-in tool, a permission rule or a pattern of a server', () => {
    expect(delegateInitCommand({ cwd: root, level: 1, hardBlock: ['Bash', 'Bash(git push *)', 'Read(//srv/Reports (2026) Q1(final)/**)', 'mcp__gmail__export*'] })).toBe(0);
    expect(JSON.parse(readFileSync(join(root, '.omc', 'delegate.jsonc'), 'utf8')).hardBlocks).toEqual(['Bash', 'Bash(git push *)', 'Read(//srv/Reports (2026) Q1(final)/**)', 'mcp__gmail__export*']);
  });

  it('refuses to write where a delegate file of the working tree already governs the directory', () => {
    mkdirSync(join(root, '.git'));
    writeConfig({ level: 1 });
    const sub = join(root, 'src');
    mkdirSync(sub);
    expect(delegateInitCommand({ cwd: sub, level: 3 })).toBe(2);
    expect(existsSync(join(sub, '.omc', 'delegate.jsonc'))).toBe(false);
  });

  it('parses the init options through the command group', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    await buildDelegateCommand().parseAsync(['init', '--level', '2', '--send', 'mcp__gmail__send*', '--hard-block', 'mcp__gmail__export*'], { from: 'user' });
    const exitCode = process.exitCode;
    process.exitCode = undefined;
    expect(exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(root, '.omc', 'delegate.jsonc'), 'utf8'))).toMatchObject({
      level: 2,
      tools: { send: ['mcp__gmail__send*'] },
      hardBlocks: ['mcp__gmail__export*'],
    });
  });

  it('is registered on the top-level program', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../../index.js');
    const names = buildProgram().commands.map((command) => command.name());
    vi.unstubAllEnvs();
    expect(names).toContain('delegate');
  });
});

describe('omc delegate check (sub-step 4)', () => {
  it('exits 1 with hardBlocks missing at level 3 when the list is absent', () => {
    writeConfig(LEVEL3);
    enableSandboxAndGuard();
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: false, missing: ['hardBlocks'] });
  });

  it('exits 0 at level 3 when hardBlocks, audit and standing orders are present and no policy file exists', () => {
    writeConfig({ ...LEVEL3, hardBlocks: ['mcp__gmail__export*'] });
    enableSandboxAndGuard();
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: true, missing: [], policy: 'not-checked' });
  });

  it('does not count a hard block with white space at level 3, and names it', () => {
    writeConfig({ ...LEVEL3, hardBlocks: ['exporting contacts', 'mcp__gmail__export* ', 'export(all contacts)'] });
    enableSandboxAndGuard();
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({
      ok: false,
      missing: ['hardBlocks'],
      warnings: [
        'hardBlocks "exporting contacts" contains white space and matches no tool',
        'hardBlocks "mcp__gmail__export* " contains white space and matches no tool',
        'hardBlocks "export(all contacts)" contains white space and matches no tool',
      ],
    });
  });

  it.each(['mcp__gmail__export*', 'Bash(git push *)', 'Read(./Private Files (old) backup(2026)/**)'])('accepts level 3 with the hard block %s, and still names the sentence', (pattern) => {
    writeConfig({ ...LEVEL3, hardBlocks: ['exporting contacts', pattern] });
    enableSandboxAndGuard();
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: true, missing: [], warnings: [expect.stringContaining('exporting contacts')] });
  });

  it.each([1, 2])('only warns of a hard block with white space at level %i', (level) => {
    writeConfig({ level, hardBlocks: ['exporting contacts'] });
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: true, missing: [], warnings: [expect.stringContaining('exporting contacts')] });
  });

  it('lists audit and standing-orders when they are missing or off', () => {
    writeConfig({ ...LEVEL3, hardBlocks: ['x'], audit: false });
    enableSandboxAndGuard();
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(JSON.parse(logged.join('\n')).missing).toEqual(['audit', 'standing-orders']);
  });

  it('counts a policy finding as missing at level 3', () => {
    writeConfig({ ...LEVEL3, hardBlocks: ['x'] });
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    enableSandboxAndGuard();
    writeFileSync(join(root, '.omc', 'policy.jsonc'), JSON.stringify({ sandbox: { requireStrictAllowlist: true } }));
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ missing: ['policy'], policy: 'checked' });
  });

  it('only reports the switch at level 1 and 2 and asks nothing of the policy', () => {
    writeConfig({ level: 1, tools: { send: ['mcp__gmail__send*'] } });
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: true, level: 1, guard: 'off', missing: [] });
  });

  it('reports the guard switch as on when OMC_DELEGATE is 1', () => {
    process.env.OMC_DELEGATE = '1';
    writeConfig({ level: 1 });
    delegateCheckCommand({ cwd: root, evidence: evidence() });
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ guard: 'on' });
  });

  it('exits 2 when there is no delegate file', () => {
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(2);
  });

  it('lists sandbox and guard as missing at level 3 when both are off', () => {
    writeConfig({ ...LEVEL3, hardBlocks: ['x'] });
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(1);
    expect(JSON.parse(logged.join('\n')).missing).toEqual(['sandbox', 'guard']);
  });

  it('reads the standing orders, the settings and the policy from the directory of the delegate file, not from the directory it runs in', () => {
    mkdirSync(join(root, '.git'));
    writeConfig({ ...LEVEL3, hardBlocks: ['mcp__gmail__export*'] });
    enableSandboxAndGuard();
    writeFileSync(join(root, '.omc', 'standing-orders.md'), '# orders\n');
    const sub = join(root, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    expect(delegateCheckCommand({ cwd: sub, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toMatchObject({ ok: true, missing: [] });
  });

  it('prints the permission rules of the file as it stands', () => {
    writeConfig({ level: 2, tools: { read: ['mcp__gmail__search*'], send: ['mcp__gmail__send*'] }, hardBlocks: ['mcp__gmail__export*'] });
    expect(delegateCheckCommand({ cwd: root, evidence: evidence() })).toBe(0);
    expect(JSON.parse(logged.join('\n')).permissions).toEqual({
      allow: ['mcp__gmail__search*'],
      ask: ['mcp__gmail__send*'],
      deny: ['mcp__gmail__export*'],
    });
  });
});
