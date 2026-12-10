import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { Command } from 'commander';
import { ralphCommand } from '../commands/ralph.js';
import { AFK_INCLUDE_USER_SETTINGS_ENV, type SpawnFn } from '../../hooks/session-end/spawn-next.js';

const spawnMock = vi.hoisted(() => vi.fn<SpawnFn>());
vi.mock('../../hooks/session-end/spawn-next.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/session-end/spawn-next.js')>()),
  defaultSpawnFn: spawnMock,
}));

const ghMock = vi.hoisted(() =>
  vi.fn<(argv: readonly string[], input: unknown) => { status: number; stdout: string; stderr: string }>());
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) =>
      args[0] === 'gh' ? ghMock(args[1] ?? [], args[2]?.input) : actual.spawnSync(...args),
  };
});

const sessionId = 'ae115e2f-8ac6-4e7b-b5ab-903c2ef0d785';
const mapRef = 'o/r#46';
const skillFile = '.claude/skills/ralph/SKILL.md';
const bundledSkill = readFileSync(new URL('../../../skills/ralph/SKILL.md', import.meta.url));
const criteria = '## Acceptance criteria\n\n- [ ] Verify the result';

function issue(number: number, label: string, body: string) {
  return { number, state: 'OPEN', labels: [{ name: label }], assignees: [] as { login: string }[], body };
}

function research(number: number, section = criteria) {
  return issue(number, 'wayfinder:research', `## Parent\n\n#46\n\n## Question\n\nInvestigate ticket ${number}\n\n${section}`);
}

function stubMap(
  children: ReturnType<typeof issue>[],
  options: { failedClaim?: number; acceptDraft?: number; removeCriteria?: number } = {},
) {
  const map = issue(46, 'wayfinder:map', '');
  ghMock.mockImplementation((args, input) => {
    const [, action, ref] = args;
    const result = (status: number, value?: unknown) => ({
      status, stdout: value === undefined ? '' : JSON.stringify(value), stderr: '',
    });
    if (action === 'list') return result(0, children);
    const ticket = ref === '46' ? map : children.find(({ number }) => number === Number(ref));
    if (action === 'view') return ticket ? result(0, ticket) : result(1);
    if (ticket && action === 'edit' && args.includes('--add-assignee')) {
      if (ticket.number === options.failedClaim) return result(1);
      ticket.assignees.push({ login: 'fixture' });
      if (ticket.number === options.removeCriteria) ticket.body = ticket.body.replace(criteria, '');
      return result(0);
    }
    if (ticket && action === 'edit' && args.includes('--add-label')) {
      ticket.labels.push({ name: args[args.indexOf('--add-label') + 1] });
      return result(0);
    }
    if (ticket && action === 'comment') {
      if (ticket.number === options.acceptDraft && typeof input === 'string' && input.startsWith('Drafted acceptance criteria')) {
        ticket.body += criteria;
      }
      return result(0);
    }
    throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
  });
}

describe('omc ralph from-map command', () => {
  let dir: string;
  let skillAtSpawn: Buffer | undefined;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-ralph-from-map-')));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude-config'));
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_SESSION_ID', undefined);
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(dir, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv(AFK_INCLUDE_USER_SETTINGS_ENV, '0');
    execFileSync('git', ['init', '--quiet', '--template='], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', [
      '-c', 'user.name=OMC Test', '-c', 'user.email=omc-test@example.invalid',
      'commit', '--quiet', '--allow-empty', '-m', 'Initialize fixture',
    ], { cwd: dir, stdio: 'ignore' });
    skillAtSpawn = undefined;
    spawnMock.mockImplementation((_command, _args, context) => {
      const path = join(context?.cwd ?? process.cwd(), skillFile);
      if (existsSync(path)) skillAtSpawn = readFileSync(path);
      return { pid: 4242, unref: vi.fn() };
    });
  });

  afterEach(() => {
    ghMock.mockReset();
    spawnMock.mockReset();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runFromMap(...args: string[]) {
    const cwd = process.cwd();
    const exitCode = process.exitCode;
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.chdir(dir);
      process.exitCode = undefined;
      const program = new Command();
      program.exitOverride();
      ralphCommand(program);
      await program.parseAsync(['ralph', 'from-map', ...args], { from: 'user' });
      return {
        status: process.exitCode ?? 0,
        output: output.mock.calls.flat().join('\n'),
        warnings: warnings.mock.calls.flat().join('\n'),
        errors: errors.mock.calls.flat().join('\n'),
      };
    } finally {
      process.chdir(cwd);
      process.exitCode = exitCode;
      output.mockRestore();
      warnings.mockRestore();
      errors.mockRestore();
    }
  }

  const launch = (...args: string[]) => runFromMap('--map', mapRef, '--execute', '--launch', '--session', sessionId, ...args);

  function expectNoLaunch() {
    expect.soft(spawnMock).not.toHaveBeenCalled();
    expect.soft(existsSync(join(dir, '.omc'))).toBe(false);
    expect(existsSync(join(dir, 'prd.json'))).toBe(false);
    expect(existsSync(join(dir, skillFile))).toBe(false);
  }

  function expectLaunchedStories(tickets: number[]) {
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [command, args, context] = spawnMock.mock.calls[0];
    expect(command).toBe('claude');
    expect(context?.cwd).toBe(dir);
    expect(args[1]).toMatch(/^\/ralph --no-deslop /);
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('project,local');
    expect(args[args.indexOf('--session-id') + 1]).toBe(sessionId);
    expect([...args[1].matchAll(/\(from #(\d+)\)/g)].map((match) => Number(match[1]))).toEqual(tickets);
    const sessionDir = join(dir, '.omc', 'state', 'sessions', sessionId);
    const prd = JSON.parse(readFileSync(join(sessionDir, 'prd.json'), 'utf8'));
    expect(prd.userStories.map((story: { notes: string }) => story.notes)).toEqual(tickets.map((ticket) => `source-ticket: o/r#${ticket}`));
    const sidecar = JSON.parse(readFileSync(join(sessionDir, 'map-run.json'), 'utf8'));
    expect(sidecar.stories.map((story: { ticket: number }) => story.ticket)).toEqual(tickets);
  }

  it('prints the frontier without writing to GitHub or spawning', async () => {
    stubMap([research(70), issue(72, 'wayfinder:grilling', '## Parent\n\n#46\n\nq')]);
    const result = await runFromMap('--map', mapRef);
    expect(result.output).toContain('dry run, nothing written');
    expect(result.output).toContain('#70 — ingest-with-criteria');
    expect(result.output).toContain('#72 — routes to human');
    expect(new Set(ghMock.mock.calls.map(([args]) => args[1]))).toEqual(new Set(['list', 'view']));
    expectNoLaunch();
  });

  it.each([
    [[], '--map <repo#number> is required'],
    [['--map', 'garbage'], 'could not parse map reference'],
  ] as const)('refuses invalid map arguments %j', async (args, error) => {
    const result = await runFromMap(...args);
    expect(result.status).toBe(1);
    expect(result.errors).toContain(error);
    expect(ghMock).not.toHaveBeenCalled();
  });

  it('refuses to launch when the only claim fails', async () => {
    stubMap([research(70)], { failedClaim: 70 });
    const result = await launch();
    expect(result.output).toContain('#70 — skipped (claim failed (gh exit 1))');
    expectNoLaunch();
    expect(result.status).toBe(1);
    expect(result.output).toContain('no successfully claimed tickets with acceptance criteria');
  });

  it('launches only the successfully claimed ticket after a partial failure', async () => {
    stubMap([research(70), research(71)], { failedClaim: 70 });
    const result = await launch();
    expect(result.status).toBe(0);
    expect(result.output).toContain('#70 — skipped (claim failed (gh exit 1))');
    expectLaunchedStories([71]);
  });

  it.each(['text', 'json'])('reports exclusions after the criteria refresh in %s output', async (format) => {
    stubMap([research(71), research(72)], { removeCriteria: 71 });
    const result = await launch(...(format === 'json' ? ['--json'] : []));
    expect(result.status).toBe(0);
    expectLaunchedStories([72]);
    const note = format === 'json' ? JSON.parse(result.output).note : result.output;
    expect(note).toContain('Excluded #71 from launch because current acceptance criteria are unavailable.');
  });

  it('reports exclusions as JSON when the spawned child has no PID', async () => {
    stubMap([research(71), research(72)], { removeCriteria: 71 });
    spawnMock.mockReturnValueOnce({ unref: vi.fn() });

    const result = await launch('--json');

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(1);
    expect(result.errors).toContain('no child process was created');
    expect(JSON.parse(result.output)).toMatchObject({
      note: 'Excluded #71 from launch because current acceptance criteria are unavailable.',
    });
  });

  it.each([
    { name: 'an empty frontier' },
    { name: 'a claim with an empty criteria section', section: '## Acceptance criteria\n\nTBD' },
    { name: 'a claim whose criteria were removed before launch', section: criteria, removeCriteria: 70 },
  ])('refuses to launch from $name', async ({ section, removeCriteria }) => {
    const ticket = section === undefined ? [] : [research(70, section)];
    stubMap(ticket, { removeCriteria });
    const result = await launch();
    if (section !== undefined) expect(result.output).toContain('#70 — claimed');
    expect(result.status).toBe(1);
    expect(result.output).toContain('no successfully claimed tickets with acceptance criteria');
    expectNoLaunch();
  });

  it('blocks all stories while a claimed ticket still needs human acceptance', async () => {
    stubMap([research(70), research(71, ''), research(72)]);
    const result = await launch();
    expect(result.status).toBe(1);
    expect(result.output).toContain('#72 — claimed');
    expect(result.output).toContain('human acceptance required');
    expect(result.output).toContain('#71: drafted criteria not yet accepted');
    expectNoLaunch();
  });

  it('uses the accepted criteria when a human supplies them before the launch gate', async () => {
    stubMap([research(70), research(71, '')], { acceptDraft: 71 });
    expect((await launch()).status).toBe(0);
    expectLaunchedStories([70, 71]);
  });

  it('materializes the project skill before launching every successfully claimed ticket', async () => {
    stubMap([research(71), research(70)]);
    expect((await launch()).status).toBe(0);
    expect(skillAtSpawn?.equals(bundledSkill), 'bundled skill bytes at spawn').toBe(true);
    expectLaunchedStories([70, 71]);
  });

  it.each(['bundled', 'customized'])('preserves the %s project skill when launching', async (copy) => {
    stubMap([research(70)]);
    const skillPath = join(dir, skillFile);
    const content = copy === 'bundled' ? bundledSkill : Buffer.from('---\nname: ralph\n---\nProject instructions\n');
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, content);
    utimesSync(skillPath, 1, 1);
    const mtime = statSync(skillPath).mtimeMs;
    const result = await launch();
    expect(result.status).toBe(0);
    expect(skillAtSpawn?.equals(content), 'project skill bytes at spawn').toBe(true);
    expect(readFileSync(skillPath).equals(content), 'project skill bytes after launch').toBe(true);
    expect(statSync(skillPath).mtimeMs).toBe(mtime);
    if (copy === 'customized') expect(result.warnings).toContain('differs from the bundled ralph skill');
    else expect(result.warnings).toBe('');
    expectLaunchedStories([70]);
  });

  it('refuses to spawn if the project skill cannot be written', async () => {
    stubMap([research(70), research(71), research(72)], { failedClaim: 71 });
    // A file in place of the directory blocks the copy even with elevated permissions.
    writeFileSync(join(dir, '.claude'), 'occupied');
    const result = await launch();
    expect(result.status).toBe(1);
    expect(result.output).toContain('could not materialize the ralph skill');
    expect(result.output).toContain('Clear the assignments for #70, #72 before retrying.');
    expectNoLaunch();
    expect(readFileSync(join(dir, '.claude'), 'utf8')).toBe('occupied');
  });
});
