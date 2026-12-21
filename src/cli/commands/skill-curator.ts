/**
 * `omc skill-curator`: status, curation runs, policy flags, archive, restore, backup and purge of learned skills.
 * The command is a user action: it works whether or not OMC_SKILL_CURATOR=1 is set.
 */

import { cpSync, existsSync, mkdirSync } from 'fs';
import { basename, isAbsolute, join } from 'path';

import { USER_SKILLS_DIR } from '../../hooks/learner/constants.js';
import {
  applyCuration,
  archiveSkill,
  archiveStamp,
  idleClockStart,
  isSkillCuratorEnabled,
  latestArchiveOf,
  listArchived,
  markCurationRun,
  planCuration,
  purgeArchived,
  readLedger,
  readSkillUsage,
  restoreSkill,
  setSkillFlag,
  skillCuratorPaths,
  usageRecordForPath,
  type CuratorSkill,
  type CurationEntry,
} from '../../hooks/learner/curator.js';
import { scanCuratorSkills } from '../../hooks/learner/curator-scan.js';
import { getWorktreeRoot } from '../../lib/worktree-paths.js';
import { getGlobalOmcConfigCandidates } from '../../utils/paths.js';

export interface SkillCuratorIo {
  now?: number;
  cwd?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

const USAGE = [
  'Usage: omc skill-curator <command>',
  '',
  '  status [--json]          list learned skills with usage, flags and the planned decision',
  '  run [--dry-run]          plan a curation pass; without --dry-run archive the planned skills',
  '  pin <name> | unpin <name>      keep a skill out of curation runs',
  '  lock <name> | unlock <name>    keep a skill out of curation runs, as pin does',
  '  adopt <name>             curate a manual skill',
  '  archive <name>           move a user skill to the archive now',
  '  restore <name|path>      move the latest archived copy back to its original path',
  '  list-archived            list archive files',
  '  backup                   copy every learned skill directory into the backups directory',
  '  purge <name> --yes       delete the latest archived copy for good',
  '  ledger                   print the ledger as JSON lines',
].join('\n');

/** The options and operand count each subcommand takes. Anything else is a usage error, so a typo never runs a command. */
const SUBCOMMAND_ARGS: ReadonlyMap<string, { flags: readonly string[]; operands: number }> = new Map([
  ['status', { flags: ['--json'], operands: 0 }],
  ['run', { flags: ['--dry-run'], operands: 0 }],
  ['pin', { flags: [], operands: 1 }],
  ['unpin', { flags: [], operands: 1 }],
  ['lock', { flags: [], operands: 1 }],
  ['unlock', { flags: [], operands: 1 }],
  ['adopt', { flags: [], operands: 1 }],
  ['archive', { flags: [], operands: 1 }],
  ['restore', { flags: [], operands: 1 }],
  ['list-archived', { flags: [], operands: 0 }],
  ['backup', { flags: [], operands: 0 }],
  ['purge', { flags: ['--yes'], operands: 1 }],
  ['ledger', { flags: [], operands: 0 }],
]);

/** The directories that hold learned skills of the user scope, as the skill finder reads them. */
function userSkillDirs(): string[] {
  return [...new Set([...getGlobalOmcConfigCandidates('skills'), USER_SKILLS_DIR])];
}

/** Resolves `<name>`: a full path, a file name (`alpha.md`) or a file name without extension (`alpha`). */
function resolveSkill(skills: CuratorSkill[], name: string): { skill?: CuratorSkill; error?: string } {
  const matches = skills.filter((skill) => skill.path === name || basename(skill.path) === name || basename(skill.path, '.md') === name);
  if (matches.length === 0) return { error: `no learned skill named ${name}` };
  if (matches.length > 1) return { error: `${name} matches ${matches.length} skills; use the full path` };
  return { skill: matches[0] };
}

function describeEntry(entry: CurationEntry): string {
  return `${entry.decision}\t${entry.path}\t${entry.reason}`;
}

/**
 * With the switch on, the idle clock starts now when no observation run is recorded (idleClockStart returns now). Every
 * skill is then idle for 0 days, so the plan cannot archive anything; say so instead of printing zeros without a reason.
 */
function idleClockNote(now: number): string | null {
  if (!isSkillCuratorEnabled() || idleClockStart(now) !== now) return null;
  return 'skill-curator: the idle clock is not running (no observation run is recorded), so no skill is idle yet and nothing is archived';
}

/**
 * Resolves an archive file name or path to the latest ledger record whose file is still present.
 */
function archiveRecordForFile(name: string): { path: string; archive: string } | null {
  const rows = readLedger();
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.action !== 'archive' || row.archive === undefined || !existsSync(row.archive)) continue;
    if (row.archive === name || basename(row.archive) === name) return { path: row.path, archive: row.archive };
  }
  return null;
}

/**
 * The latest available archived copy of a skill, named by its absolute path, its file name (`alpha` or `alpha.md`), or
 * its archive file name/path. A file name shared by several archived skills is refused, and the error lists their paths.
 */
function archivedCopyOf(name: string): { path: string; archive: string } | null {
  const explicit = archiveRecordForFile(name);
  if (explicit) return explicit;
  if (isAbsolute(name)) return latestArchiveOf(name);
  const fileName = name.endsWith('.md') ? name : `${name}.md`;
  const paths = [...new Set(readLedger()
    .filter((row) => row.action === 'archive' && basename(row.path) === fileName)
    .map((row) => row.path))];
  if (paths.length > 1) {
    throw new Error(`several archived skills are named ${fileName}; pass the skill path:\n${paths.join('\n')}`);
  }
  return paths.length === 1 ? latestArchiveOf(paths[0]) : null;
}

export function skillCuratorCommand(args: string[], io: SkillCuratorIo = {}): number {
  const fail = io.err ?? ((line: string) => console.error(line));
  try {
    return dispatchSkillCurator(args, io);
  } catch (error) {
    fail(`skill-curator: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function dispatchSkillCurator(args: string[], io: SkillCuratorIo): number {
  const now = io.now ?? Date.now();
  const cwd = io.cwd ?? process.cwd();
  const projectRoot = getWorktreeRoot(cwd) ?? cwd;
  const out = io.out ?? ((line: string) => console.log(line));
  const fail = io.err ?? ((line: string) => console.error(line));
  const [command, ...rest] = args;
  const spec = command === undefined ? undefined : SUBCOMMAND_ARGS.get(command);
  if (spec) {
    const unknown = rest.find((arg) => arg.startsWith('-') && !spec.flags.includes(arg));
    if (unknown !== undefined) {
      fail(`unknown option ${unknown} for ${command}\n${USAGE}`);
      return 2;
    }
  }
  const flags = new Set(rest.filter((arg) => arg.startsWith('-')));
  const operands = rest.filter((arg) => !arg.startsWith('-'));
  if (spec && operands.length > spec.operands) {
    fail(`${command} takes ${spec.operands} operand(s), got ${operands.length}\n${USAGE}`);
    return 2;
  }
  const name = operands[0];

  const withSkill = (run: (skill: CuratorSkill) => number): number => {
    if (!name) {
      fail(`missing <name>\n${USAGE}`);
      return 2;
    }
    const resolved = resolveSkill(scanCuratorSkills(projectRoot, 'all'), name);
    if (!resolved.skill) {
      fail(resolved.error ?? `no learned skill named ${name}`);
      return 1;
    }
    return run(resolved.skill);
  };

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
      out(USAGE);
      return 0;

    case 'status': {
      const skills = scanCuratorSkills(projectRoot, 'all');
      const usage = readSkillUsage();
      const plan = planCuration(now, skills, usage, idleClockStart(now));
      const decisions = new Map(plan.map((entry): [string, CurationEntry] => [entry.path, entry]));
      const note = idleClockNote(now);
      if (note) fail(note);
      const rows = skills.map((skill) => {
        const record = usageRecordForPath(usage, skill.path);
        return {
          name: basename(skill.path, '.md'),
          path: skill.path,
          scope: skill.scope,
          source: skill.source,
          state: record?.state ?? 'active',
          injections: record?.injections ?? 0,
          lastInjected: record?.lastInjected ?? null,
          pinned: record?.pinned ?? false,
          locked: record?.locked ?? false,
          adopted: record?.adopted ?? false,
          idleDays: Math.floor(decisions.get(skill.path)?.idleDays ?? 0),
          decision: decisions.get(skill.path)?.decision ?? 'active',
        };
      });
      if (flags.has('--json')) {
        out(JSON.stringify(rows, null, 2));
      } else {
        for (const row of rows) {
          out(`${row.decision}\t${row.name}\t${row.scope}\t${row.source ?? 'unknown'}\tinjections=${row.injections}\tidle=${row.idleDays}d\t${row.path}`);
        }
      }
      return 0;
    }

    case 'run': {
      const entries = planCuration(now, scanCuratorSkills(projectRoot, 'all'), readSkillUsage(), idleClockStart(now));
      const note = idleClockNote(now);
      if (note) fail(note);
      if (flags.has('--dry-run')) {
        for (const entry of entries) out(describeEntry(entry));
        return 0;
      }
      const result = applyCuration(entries, now);
      for (const entry of entries) out(describeEntry(entry));
      out(`archived=${result.archived.length} stale=${result.stale.length}`);
      if (result.failed.length > 0) {
        for (const failure of result.failed) fail(`failed ${failure.path}: ${failure.reason}`);
        return 1;
      }
      markCurationRun(now);
      return 0;
    }

    case 'pin':
    case 'unpin':
    case 'lock':
    case 'unlock':
    case 'adopt': {
      const flag = { pin: 'pinned', unpin: 'pinned', lock: 'locked', unlock: 'locked', adopt: 'adopted' }[command] as 'pinned' | 'locked' | 'adopted';
      const value = command === 'pin' || command === 'lock' || command === 'adopt';
      return withSkill((skill) => {
        setSkillFlag(skill.path, flag, value, now);
        out(`${command} ${skill.path}`);
        return 0;
      });
    }

    case 'archive':
      return withSkill((skill) => {
        if (skill.scope !== 'user') {
          fail(`project skills are reported only: ${skill.path}`);
          return 1;
        }
        const usage = usageRecordForPath(readSkillUsage(), skill.path);
        if (usage?.pinned || usage?.locked) {
          fail(`${usage.pinned ? 'pinned' : 'locked'} skills are not archived: ${skill.path}`);
          return 1;
        }
        try {
          out(`archived ${archiveSkill(skill.path, now)}`);
          return 0;
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
          return 1;
        }
      });

    case 'restore': {
      if (!name) {
        fail(`missing <name>\n${USAGE}`);
        return 2;
      }
      let latest: ReturnType<typeof archivedCopyOf>;
      try {
        latest = archivedCopyOf(name);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
        return 1;
      }
      if (!latest) {
        fail(`no archived skill named ${name}`);
        return 1;
      }
      if (existsSync(latest.path)) {
        fail(`already exists: ${latest.path}`);
        return 1;
      }
      if (!existsSync(latest.archive)) {
        fail(`archived file is missing: ${latest.archive}`);
        return 1;
      }
      restoreSkill(latest.archive, latest.path, now);
      out(`restored ${latest.path}`);
      return 0;
    }

    case 'list-archived':
      for (const file of listArchived()) out(file);
      return 0;

    case 'backup': {
      const dir = join(skillCuratorPaths().backupsDir, archiveStamp(now));
      mkdirSync(dir, { recursive: true });
      userSkillDirs().forEach((source, index) => {
        if (!existsSync(source)) return;
        cpSync(source, join(dir, `${index}-${basename(source)}`), { recursive: true, dereference: true });
      });
      out(dir);
      return 0;
    }

    case 'purge': {
      if (!name) {
        fail(`missing <name>\n${USAGE}`);
        return 2;
      }
      if (!flags.has('--yes')) {
        fail('purge deletes the archived file for good; repeat with --yes');
        return 1;
      }
      let latest: ReturnType<typeof archivedCopyOf>;
      try {
        latest = archivedCopyOf(name);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
        return 1;
      }
      if (!latest || !existsSync(latest.archive)) {
        fail(`no archived copy of ${name}`);
        return 1;
      }
      purgeArchived(latest.archive, latest.path, now);
      out(`purged ${latest.archive}`);
      return 0;
    }

    case 'ledger':
      for (const row of readLedger()) out(JSON.stringify(row));
      return 0;

    default:
      fail(`unknown command: ${command}\n${USAGE}`);
      return 2;
  }
}
