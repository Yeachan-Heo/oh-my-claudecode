/**
 * `omc skill-curator` command (sub-step c). The command is called in-process with an injected clock, working
 * directory and output sinks; OMC_HOME points at a temporary directory.
 */

import { createHash } from 'crypto';
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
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

const TWICE_NEWER = `${skillText('twice', 'extracted')}newer\n`;

/** Two archived copies of one skill path: `older` archived first, `newer` archived last, with different bytes. */
function archivedTwice(): { path: string; older: string; newer: string } {
  mkdirSync(userDir, { recursive: true });
  const path = join(userDir, 'twice.md');
  writeFileSync(path, skillText('twice', 'extracted'));
  const older = archiveSkill(path, NOW - DAY);
  writeFileSync(path, TWICE_NEWER);
  const newer = archiveSkill(path, NOW);
  return { path, older, newer };
}

/** Writes the purge row a purge leaves once its ledger write has succeeded. */
function recordPurge(archive: string, path: string): void {
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  appendFileSync(skillCuratorPaths().ledgerFile, `${JSON.stringify({ action: 'purge', path, archive, sha256, at: NOW })}\n`);
}

function ledgerRows(action: string): Array<{ archive?: string; sha256?: string }> {
  return readFileSync(skillCuratorPaths().ledgerFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { action: string; archive?: string; sha256?: string })
    .filter((row) => row.action === action);
}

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

  it('backup copies the configured Claude learned-skills directory', async () => {
    const claudeDir = join(tmp, 'claude-config');
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    vi.resetModules();
    try {
      const { skillCuratorCommand: configuredCommand } = await import('../cli/commands/skill-curator.js');
      const learned = join(claudeDir, 'skills', 'omc-learned', 'cfg.md');
      mkdirSync(join(learned, '..'), { recursive: true });
      writeFileSync(learned, skillText('cfg', 'extracted'));
      const lines: string[] = [];

      expect(configuredCommand(['backup'], {
        now: NOW, cwd: projectRoot, out: (line) => lines.push(line), err: (line) => err.push(line),
      })).toBe(0);

      const copies = readdirSync(lines[0], { recursive: true }) as string[];
      expect(copies.some((name) => name.endsWith('cfg.md'))).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
      vi.resetModules();
    }
  });

  it.skipIf(process.platform === 'win32')('backup copies the contents of a symlinked skill root, not the link', () => {
    const realDir = join(tmp, 'real-skills');
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, 'linked.md'), skillText('linked', 'extracted'));
    mkdirSync(omcHome, { recursive: true });
    symlinkSync(realDir, join(omcHome, 'skills'), 'dir');

    expect(run(['backup'])).toBe(0);

    const copyName = readdirSync(out[0]).find((name) => name.endsWith('-skills'));
    expect(copyName).toBeDefined();
    const copy = join(out[0], copyName as string);
    expect(lstatSync(copy).isSymbolicLink()).toBe(false);
    expect(readdirSync(copy)).toContain('linked.md');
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

  it('purge --yes after an interrupted purge without a purge row deletes the newest copy and keeps the older one', () => {
    const { path, older, newer } = archivedTwice();
    renameSync(newer, `${newer}.purging`);

    expect(run(['purge', path, '--yes'])).toBe(0);

    expect(existsSync(newer)).toBe(false);
    expect(existsSync(`${newer}.purging`)).toBe(false);
    expect(existsSync(older)).toBe(true);
    expect(ledgerRows('purge').map((row) => row.archive)).toEqual([newer]);
  });

  it('purge --yes after an interrupted purge with a purge row deletes the older copy', () => {
    const { path, older, newer } = archivedTwice();
    recordPurge(newer, path);
    renameSync(newer, `${newer}.purging`);

    expect(run(['purge', path, '--yes'])).toBe(0);

    expect(existsSync(`${newer}.purging`)).toBe(false);
    expect(existsSync(older)).toBe(false);
    expect(ledgerRows('purge').map((row) => row.archive)).toEqual([newer, older]);
  });

  it('restore after an interrupted purge without a purge row brings back the newest copy', () => {
    const { path, older, newer } = archivedTwice();
    renameSync(newer, `${newer}.purging`);

    expect(run(['restore', path])).toBe(0);

    expect(readFileSync(path, 'utf8')).toBe(TWICE_NEWER);
    expect(existsSync(older)).toBe(true);
    expect(existsSync(newer)).toBe(false);
  });

  it('purge --yes of the only copy after an interrupted purge deletes it, and list-archived shows it while staged', () => {
    mkdirSync(userDir, { recursive: true });
    const path = join(userDir, 'lone.md');
    writeFileSync(path, skillText('lone', 'extracted'));
    const archive = archiveSkill(path, NOW);
    renameSync(archive, `${archive}.purging`);

    out = [];
    expect(run(['list-archived'])).toBe(0);
    expect(out).toEqual([basename(archive)]);

    expect(run(['purge', path, '--yes'])).toBe(0);

    expect(existsSync(archive)).toBe(false);
    expect(existsSync(`${archive}.purging`)).toBe(false);
    expect(ledgerRows('purge').map((row) => row.archive)).toEqual([archive]);
  });

  it('purge --yes of the only copy with a purge row after an interrupted purge fails and leaves no staged file', () => {
    mkdirSync(userDir, { recursive: true });
    const path = join(userDir, 'done.md');
    writeFileSync(path, skillText('done', 'extracted'));
    const archive = archiveSkill(path, NOW);
    recordPurge(archive, path);
    renameSync(archive, `${archive}.purging`);

    expect(run(['purge', path, '--yes'])).toBe(1);

    expect(existsSync(`${archive}.purging`)).toBe(false);
    expect(err.join('\n')).toContain('no archived copy');
    expect(ledgerRows('purge')).toHaveLength(1);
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
});

describe('omc skill-curator lookups around staged purges', () => {
  it('purges a copy whose purge row was recorded while its file is still there', () => {
    const path = writeSkill('again', 'extracted', NOW - 60 * DAY);
    const archive = archiveSkill(path, NOW);
    recordPurge(archive, path);

    expect(run(['purge', path, '--yes'])).toBe(0);

    expect(existsSync(archive)).toBe(false);
    expect(existsSync(`${archive}.purging`)).toBe(false);
    expect(ledgerRows('purge').map((row) => row.archive)).toEqual([archive, archive]);
  });

  it('a staged copy that cannot be settled, a staged directory and a foreign file do not block other skills', () => {
    const bee = writeSkill('bee', 'extracted', NOW - 60 * DAY);
    const beeArchive = archiveSkill(bee, NOW);
    const beeBytes = readFileSync(beeArchive);
    const cee = writeSkill('cee', 'extracted', NOW - 60 * DAY);
    const ceeArchive = archiveSkill(cee, NOW);
    const ceeBytes = readFileSync(ceeArchive);
    // Same name, other bytes: settling this copy would overwrite the archive, so the error belongs to cee alone.
    writeFileSync(`${ceeArchive}.purging`, 'other bytes');
    const dir = writeSkill('dir', 'extracted', NOW - 60 * DAY);
    mkdirSync(`${archiveSkill(dir, NOW)}.purging`);
    const eee = writeSkill('eee', 'extracted', NOW - 60 * DAY);
    archiveSkill(eee, NOW);
    const foreign = join(skillCuratorPaths().archiveDir, 'notes.md.purging');
    writeFileSync(foreign, 'foreign');

    out = [];
    expect(run(['list-archived'])).toBe(0);
    expect(out).toContain(basename(beeArchive));

    expect(run(['restore', 'bee'])).toBe(0);
    expect(readFileSync(bee).equals(beeBytes)).toBe(true);
    expect(run(['purge', 'eee', '--yes'])).toBe(0);

    expect(run(['restore', 'cee'])).toBe(1);
    expect(existsSync(cee)).toBe(false);
    expect(readFileSync(ceeArchive).equals(ceeBytes)).toBe(true);
    expect(readFileSync(`${ceeArchive}.purging`, 'utf8')).toBe('other bytes');
    expect(readFileSync(foreign, 'utf8')).toBe('foreign');
    expect(existsSync(join(skillCuratorPaths().archiveDir, 'notes.md'))).toBe(false);
  });
});
