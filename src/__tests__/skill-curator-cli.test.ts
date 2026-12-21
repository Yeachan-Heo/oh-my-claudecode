/**
 * `omc skill-curator` command (sub-step c). The command is called in-process with an injected clock, working
 * directory and output sinks; OMC_HOME points at a temporary directory.
 */

import { createHash } from 'crypto';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { skillCuratorCommand } from '../cli/commands/skill-curator.js';
import { archiveSkill, recordSkillUsage, skillCuratorPaths, type SkillUsageMap } from '../hooks/learner/curator.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-18T12:00:00Z');
const SAVED_OMC_HOME = process.env.OMC_HOME;
const SAVED_SKILL_CURATOR = process.env.OMC_SKILL_CURATOR;

let tmp = '';
let omcHome = '';
let projectRoot = '';
let userDir = '';
let out: string[] = [];
let err: string[] = [];

function run(args: string[]): number {
  return skillCuratorCommand(args, {
    now: NOW,
    cwd: projectRoot,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
}

function skillText(name: string, source: string): string {
  return `---\nid: ${name}\nname: ${name}\ndescription: ${name} skill\ntriggers: [${name}]\nsource: ${source}\n---\n\n# ${name}\n`;
}

function writeSkill(name: string, source: string, mtimeMs: number): string {
  mkdirSync(userDir, { recursive: true });
  const path = join(userDir, `${name}.md`);
  writeFileSync(path, skillText(name, source));
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
  return path;
}

function record(lastInjected: number | null, extra: Record<string, boolean> = {}) {
  return {
    injections: 3,
    firstSeen: NOW - 120 * DAY,
    lastInjected,
    pinned: false,
    locked: false,
    adopted: false,
    state: 'active' as const,
    ...extra,
  };
}

function writeSchedule(schedule: { lastRunAt: number | null; sessionStartAt: number | null; trackingStartedAt: number | null }): void {
  const { stateFile } = skillCuratorPaths();
  mkdirSync(join(stateFile, '..'), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(schedule));
}

function snapshotDir(dir: string): string {
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .sort()
    .map((name) => `${name}:${createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')}`)
    .join('\n');
}

/** Fixture: A archivable, B stale, C active (unused, fresh mtime), D pinned, E manual. */
function fixture(): { paths: Record<'A' | 'B' | 'C' | 'D' | 'E', string>; bytesA: Buffer } {
  const paths = {
    A: writeSkill('A', 'extracted', NOW - 90 * DAY),
    B: writeSkill('B', 'extracted', NOW - 90 * DAY),
    C: writeSkill('C', 'extracted', NOW - 3 * DAY),
    D: writeSkill('D', 'extracted', NOW - 90 * DAY),
    E: writeSkill('E', 'manual', NOW - 90 * DAY),
  };
  const usage: SkillUsageMap = {
    [paths.A]: record(NOW - 31 * DAY),
    [paths.B]: record(NOW - 15 * DAY),
    [paths.D]: record(NOW - 40 * DAY, { pinned: true }),
    [paths.E]: record(NOW - 40 * DAY),
  };
  const { usageFile } = skillCuratorPaths();
  mkdirSync(join(usageFile, '..'), { recursive: true });
  writeFileSync(usageFile, JSON.stringify(usage));
  // The switch has been on for 120 days and the last session start with it on was an hour ago: no gap in observation.
  writeSchedule({ lastRunAt: null, sessionStartAt: NOW - HOUR, trackingStartedAt: NOW - 120 * DAY });
  return { paths, bytesA: readFileSync(paths.A) };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'skill-curator-cli-'));
  omcHome = join(tmp, 'omc-home');
  projectRoot = join(tmp, 'project');
  userDir = join(omcHome, 'skills');
  mkdirSync(projectRoot, { recursive: true });
  process.env.OMC_HOME = omcHome;
  process.env.OMC_SKILL_CURATOR = '1';
  out = [];
  err = [];
});

afterEach(() => {
  if (SAVED_OMC_HOME === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = SAVED_OMC_HOME;
  if (SAVED_SKILL_CURATOR === undefined) delete process.env.OMC_SKILL_CURATOR;
  else process.env.OMC_SKILL_CURATOR = SAVED_SKILL_CURATOR;
  rmSync(tmp, { recursive: true, force: true });
});

describe('omc skill-curator (sub-step c)', () => {
  it('run --dry-run prints the plan and changes no file', () => {
    fixture();
    const before = snapshotDir(userDir);

    expect(run(['run', '--dry-run'])).toBe(0);

    expect(snapshotDir(userDir)).toBe(before);
    expect(out.join('\n')).toMatch(/archive/);
  });

  it('restores an archived skill byte for byte; a second restore is refused with already exists', () => {
    const { paths, bytesA } = fixture();
    expect(run(['run'])).toBe(0);
    expect(existsSync(paths.A)).toBe(false);

    expect(run(['restore', 'A'])).toBe(0);
    expect(readFileSync(paths.A).equals(bytesA)).toBe(true);
    out = [];
    expect(run(['list-archived'])).toBe(0);
    expect(out).toEqual([]);

    out = [];
    expect(run(['restore', 'A'])).toBe(1);
    expect(err.join('\n')).toMatch(/already exists/);
  });

  it('adopt makes a manual skill archivable by the next run', () => {
    const { paths } = fixture();
    expect(run(['run'])).toBe(0);
    expect(existsSync(paths.E)).toBe(true);

    expect(run(['adopt', 'E'])).toBe(0);
    expect(run(['run'])).toBe(0);

    expect(existsSync(paths.E)).toBe(false);
  });

  it('purge without --yes fails with code 1 and keeps the archived file', () => {
    fixture();
    expect(run(['run'])).toBe(0);
    const archived = readdirSync(skillCuratorPaths().archiveDir);
    expect(archived).toHaveLength(1);

    expect(run(['purge', 'A'])).toBe(1);

    expect(readdirSync(skillCuratorPaths().archiveDir)).toEqual(archived);
  });

  it('backup copies every learned skill file into a new backup directory', () => {
    const { paths } = fixture();

    expect(run(['backup'])).toBe(0);

    const backupRoot = skillCuratorPaths().backupsDir;
    const [stamp] = readdirSync(backupRoot);
    expect(stamp).toBeDefined();
    const copies = readdirSync(join(backupRoot, stamp), { recursive: true }) as string[];
    const copied = copies.filter((name) => name.endsWith('.md')).map((name) => name.split(/[\\/]/).pop());
    expect(copied.sort()).toEqual(Object.values(paths).map((p) => p.split(/[\\/]/).pop()).sort());
  });

  it('lock and unlock toggle the flag shown by status --json', () => {
    fixture();

    expect(run(['lock', 'C'])).toBe(0);
    out = [];
    expect(run(['status', '--json'])).toBe(0);
    const rows = JSON.parse(out.join('\n')) as Array<{ name: string; locked: boolean }>;
    expect(rows.find((row) => row.name === 'C')?.locked).toBe(true);

    expect(run(['unlock', 'C'])).toBe(0);
    out = [];
    expect(run(['status', '--json'])).toBe(0);
    const after = JSON.parse(out.join('\n')) as Array<{ name: string; locked: boolean }>;
    expect(after.find((row) => row.name === 'C')?.locked).toBe(false);
  });

  it('run does not archive a never-used skill before the switch has been on', () => {
    const path = writeSkill('N', 'extracted', NOW - 90 * DAY);

    expect(run(['run'])).toBe(0);

    expect(existsSync(path)).toBe(true);
  });

  it('run and status say the idle clock is not running when no observation run is recorded, with usage from the real writer', () => {
    const path = writeSkill('U', 'extracted', NOW - 90 * DAY);
    recordSkillUsage([path], NOW - 40 * DAY);

    expect(run(['run'])).toBe(0);

    expect(existsSync(path)).toBe(true);
    expect(out).toContain('archived=0 stale=0');
    expect(err.join('\n')).toMatch(/idle clock is not running/);
    err = [];
    expect(run(['status', '--json'])).toBe(0);
    expect(err.join('\n')).toMatch(/idle clock is not running/);
  });

  it('run reports a failed archive on stderr, exits 1 and does not mark the run', () => {
    const { paths } = fixture();
    // The ledger path is a directory, so the archive of A fails after its file moved; archiveSkill moves it back.
    mkdirSync(skillCuratorPaths().ledgerFile, { recursive: true });

    expect(run(['run'])).toBe(1);

    expect(err.join('\n')).toContain(`failed ${paths.A}:`);
    expect(out).toContain('archived=0 stale=1');
    expect(existsSync(paths.A)).toBe(true);
    expect(JSON.parse(readFileSync(skillCuratorPaths().stateFile, 'utf8')).lastRunAt).toBeNull();
  });

  it('run without the switch on archives nothing: usage is not recorded, so no skill is idle', () => {
    const { paths } = fixture();
    delete process.env.OMC_SKILL_CURATOR;

    expect(run(['run'])).toBe(0);

    expect(existsSync(paths.A)).toBe(true);
  });

  it('run after a gap in observation (no session start with the switch on for over 7 days) archives nothing', () => {
    const { paths } = fixture();
    writeSchedule({ lastRunAt: NOW - 200 * DAY, sessionStartAt: NOW - 200 * DAY, trackingStartedAt: NOW - 400 * DAY });

    expect(run(['run'])).toBe(0);

    expect(existsSync(paths.A)).toBe(true);
  });

  it('run after restore does not archive the restored skill again', () => {
    const { paths } = fixture();
    expect(run(['run'])).toBe(0);
    expect(existsSync(paths.A)).toBe(false);
    expect(run(['restore', 'A'])).toBe(0);

    expect(run(['run'])).toBe(0);

    expect(existsSync(paths.A)).toBe(true);
  });

  it('archive refuses a pinned skill and a project skill and moves neither', () => {
    const { paths } = fixture();
    const projectSkill = join(projectRoot, '.omc', 'skills', 'P.md');
    mkdirSync(join(projectSkill, '..'), { recursive: true });
    writeFileSync(projectSkill, skillText('P', 'extracted'));

    expect(run(['archive', 'D'])).toBe(1);
    expect(err.join('\n')).toMatch(/pinned skills are not archived/);
    expect(run(['archive', 'P'])).toBe(1);
    expect(err.join('\n')).toMatch(/project skills are reported only/);

    expect(existsSync(paths.D)).toBe(true);
    expect(existsSync(projectSkill)).toBe(true);
  });

  it('pin keeps a skill out of the next curation run', () => {
    const { paths } = fixture();
    expect(run(['pin', 'A'])).toBe(0);

    expect(run(['run'])).toBe(0);

    expect(existsSync(paths.A)).toBe(true);
  });

  it('purge --yes deletes the archived file and writes a purge row with its sha256', () => {
    const { paths, bytesA } = fixture();
    expect(run(['run'])).toBe(0);
    const [archivedName] = readdirSync(skillCuratorPaths().archiveDir);
    const archived = join(skillCuratorPaths().archiveDir, archivedName);

    expect(run(['purge', 'A', '--yes'])).toBe(0);

    expect(existsSync(archived)).toBe(false);
    expect(existsSync(paths.A)).toBe(false);
    const purgeRow = readFileSync(skillCuratorPaths().ledgerFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { action: string; sha256?: string })
      .find((row) => row.action === 'purge');
    expect(purgeRow?.sha256).toBe(createHash('sha256').update(bytesA).digest('hex'));
  });

  it('purge of a skill restored since its archive is refused and deletes nothing', () => {
    fixture();
    expect(run(['run'])).toBe(0);
    expect(run(['restore', 'A'])).toBe(0);
    const before = snapshotDir(skillCuratorPaths().archiveDir);

    expect(run(['purge', 'A', '--yes'])).toBe(1);

    expect(snapshotDir(skillCuratorPaths().archiveDir)).toBe(before);
  });

  it('an unknown subcommand exits with code 2', () => {
    expect(run(['bogus'])).toBe(2);
  });

  it('a misspelled or unknown flag exits with code 2 and moves no skill, so run never archives by accident', () => {
    const { paths } = fixture();
    const before = snapshotDir(userDir);

    for (const flag of ['--dryrun', '--dry', '--dry_run', '-n']) {
      err = [];
      expect(run(['run', flag])).toBe(2);
      expect(err.join('\n')).toContain(flag);
    }

    expect(snapshotDir(userDir)).toBe(before);
    expect(existsSync(paths.A)).toBe(true);
  });

  it('extra operands and flags a command does not take exit with code 2 and change nothing', () => {
    const { paths } = fixture();
    const before = snapshotDir(userDir);

    expect(run(['run', 'A'])).toBe(2);
    expect(run(['run', '--json'])).toBe(2);
    expect(run(['status', '--dry-run'])).toBe(2);
    expect(run(['pin', 'A', 'B'])).toBe(2);

    expect(snapshotDir(userDir)).toBe(before);
    expect(existsSync(paths.A)).toBe(true);
  });

  it('status prints the path of each nested learned skill, so SKILL files can be told apart and pinned by path', () => {
    const a = join(userDir, 'a', 'SKILL.md');
    const b = join(userDir, 'b', 'SKILL.md');
    mkdirSync(join(userDir, 'a'), { recursive: true });
    mkdirSync(join(userDir, 'b'), { recursive: true });
    writeFileSync(a, skillText('a', 'extracted'));
    writeFileSync(b, skillText('b', 'extracted'));

    expect(run(['status'])).toBe(0);

    expect(out.some((line) => line.includes(`\t${a}`))).toBe(true);
    expect(out.some((line) => line.includes(`\t${b}`))).toBe(true);
  });

  it('restore by path brings back the named nested skill, not another skill with the same file name', () => {
    const a = join(userDir, 'a', 'SKILL.md');
    const b = join(userDir, 'b', 'SKILL.md');
    mkdirSync(join(userDir, 'a'), { recursive: true });
    mkdirSync(join(userDir, 'b'), { recursive: true });
    writeFileSync(a, skillText('a', 'extracted'));
    writeFileSync(b, skillText('b', 'extracted'));
    archiveSkill(a, NOW);
    archiveSkill(b, NOW);

    expect(run(['restore', b])).toBe(0);

    expect(existsSync(b)).toBe(true);
    expect(existsSync(a)).toBe(false);
  });

  it('restore by file name refuses when two archived skills share it, and names both paths', () => {
    const a = join(userDir, 'a', 'SKILL.md');
    const b = join(userDir, 'b', 'SKILL.md');
    mkdirSync(join(userDir, 'a'), { recursive: true });
    mkdirSync(join(userDir, 'b'), { recursive: true });
    writeFileSync(a, skillText('a', 'extracted'));
    writeFileSync(b, skillText('b', 'extracted'));
    archiveSkill(a, NOW);
    archiveSkill(b, NOW);

    expect(run(['restore', 'SKILL'])).toBe(1);

    expect(err.join('\n')).toContain(a);
    expect(err.join('\n')).toContain(b);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
  });

  it('describes lock as keeping a skill out of curation runs, not as blocking edits', () => {
    run(['help']);
    const lockLine = out.find((line) => line.includes('lock <name> | unlock <name>'));
    expect(lockLine).toContain('keep a skill out of curation runs');
    expect(lockLine).not.toContain('block edits');
  });

  it.skipIf(process.platform === 'win32')('backup snapshots contents when a user skill root is a symlink', () => {
    fixture();
    const realDir = join(tmp, 'real-skills');
    renameSync(userDir, realDir);
    symlinkSync(realDir, userDir, 'dir');
    const liveBytes = readFileSync(join(realDir, 'A.md'));

    expect(run(['backup'])).toBe(0);
    const backupRoot = skillCuratorPaths().backupsDir;
    const [stamp] = readdirSync(backupRoot);
    const copies = readdirSync(join(backupRoot, stamp), { recursive: true }) as string[];
    const backupName = copies.find((name) => name.endsWith('A.md'));
    expect(backupName).toBeDefined();
    const backupA = join(backupRoot, stamp, backupName as string);
    expect(lstatSync(backupA).isFile()).toBe(true);
    expect(readFileSync(backupA).equals(liveBytes)).toBe(true);

    expect(run(['archive', 'A'])).toBe(0);
    expect(readFileSync(backupA).equals(liveBytes)).toBe(true);
  });

  it('finds project skills when the command runs from a repository subdirectory', () => {
    const projectSkill = join(projectRoot, '.omc', 'skills', 'P.md');
    mkdirSync(join(projectRoot, '.omc', 'skills'), { recursive: true });
    writeFileSync(projectSkill, skillText('P', 'extracted'));
    const subdir = join(projectRoot, 'src');
    mkdirSync(subdir, { recursive: true });
    expect(spawnSync('git', ['init', '-q', projectRoot]).status).toBe(0);
    const io = { now: NOW, cwd: subdir, out: (line: string) => out.push(line), err: (line: string) => err.push(line) };

    out = [];
    expect(skillCuratorCommand(['status', '--json'], io)).toBe(0);
    const rows = JSON.parse(out.join('\n')) as Array<{ path: string; scope: string }>;
    expect(rows.some((row) => row.scope === 'project' && row.path === projectSkill)).toBe(true);

    out = [];
    expect(skillCuratorCommand(['lock', 'P'], io)).toBe(0);
    expect(out.join('\n')).toContain(projectSkill);
  });

  it('restores the latest available archive after the newest copy was purged', () => {
    const path = writeSkill('alpha', 'extracted', NOW - 90 * DAY);
    expect(run(['archive', 'alpha'])).toBe(0);
    writeSkill('alpha', 'extracted', NOW - 30 * DAY);
    expect(run(['archive', 'alpha'])).toBe(0);

    expect(run(['purge', 'alpha', '--yes'])).toBe(0);
    out = [];
    expect(run(['list-archived'])).toBe(0);
    expect(out.join('\n')).toContain('alpha.md');

    expect(run(['restore', 'alpha'])).toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it('restores an older archived generation by its archive file name', () => {
    const path = writeSkill('alpha', 'extracted', NOW - 90 * DAY);
    expect(run(['archive', 'alpha'])).toBe(0);
    out = [];
    expect(run(['list-archived'])).toBe(0);
    const archiveName = out[out.length - 1];

    expect(run(['restore', archiveName])).toBe(0);
    expect(existsSync(path)).toBe(true);
  });

  it('persists stale state after run for a never-injected skill', () => {
    const path = writeSkill('never-injected', 'extracted', NOW - 20 * DAY);
    writeSchedule({ lastRunAt: null, sessionStartAt: NOW - HOUR, trackingStartedAt: NOW - 120 * DAY });

    expect(run(['run'])).toBe(0);
    out = [];
    expect(run(['status', '--json'])).toBe(0);
    const rows = JSON.parse(out.join('\n')) as Array<{ path: string; state: string; decision: string; injections: number }>;
    expect(rows.find((row) => row.path === path)).toMatchObject({ state: 'stale', decision: 'stale', injections: 0 });
  });

  it.skipIf(process.getuid?.() === 0)('status still lists the other skills when one learned file cannot be read', () => {
    writeSkill('readable', 'extracted', NOW - 3 * DAY);
    const unreadable = writeSkill('unreadable', 'extracted', NOW - 3 * DAY);
    chmodSync(unreadable, 0o000);
    try {
      expect(run(['status', '--json'])).toBe(0);
      expect(out.join('\n')).toContain('readable');
    } finally {
      chmodSync(unreadable, 0o644);
    }
  });

  it('uses CLAUDE_CONFIG_DIR for scanning, backups and archiving instead of the default profile', async () => {
    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    const savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const defaultHome = join(tmp, 'default-home');
    const activeConfig = join(tmp, 'active-profile');
    const defaultSkill = join(defaultHome, '.claude', 'skills', 'omc-learned', 'alpha.md');
    const activeSkill = join(activeConfig, 'skills', 'omc-learned', 'alpha.md');
    mkdirSync(dirname(defaultSkill), { recursive: true });
    mkdirSync(dirname(activeSkill), { recursive: true });
    writeFileSync(defaultSkill, `${skillText('alpha', 'extracted')}# default profile\n`);
    writeFileSync(activeSkill, `${skillText('alpha', 'extracted')}# active profile\n`);
    process.env.HOME = defaultHome;
    process.env.USERPROFILE = defaultHome;
    process.env.CLAUDE_CONFIG_DIR = activeConfig;
    vi.resetModules();
    try {
      const { skillCuratorCommand: command } = await import('../cli/commands/skill-curator.js');
      const runDynamic = (args: string[]) => {
        out = [];
        err = [];
        return command(args, { now: NOW, cwd: projectRoot, out: (line) => out.push(line), err: (line) => err.push(line) });
      };

      expect(runDynamic(['backup'])).toBe(0);
      const backupRoot = skillCuratorPaths().backupsDir;
      const [stamp] = readdirSync(backupRoot);
      const copiedFiles: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else copiedFiles.push(full);
        }
      };
      walk(join(backupRoot, stamp));
      expect(copiedFiles.some((file) => readFileSync(file, 'utf8').includes('# active profile'))).toBe(true);
      expect(copiedFiles.some((file) => readFileSync(file, 'utf8').includes('# default profile'))).toBe(false);

      expect(runDynamic(['archive', 'alpha'])).toBe(0);
      expect(existsSync(activeSkill)).toBe(false);
      expect(existsSync(defaultSkill)).toBe(true);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
      vi.resetModules();
    }
  });
});
