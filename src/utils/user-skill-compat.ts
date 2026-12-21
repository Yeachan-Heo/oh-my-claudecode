import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { getClaudeConfigDir } from './config-dir.js';

const CLAUDE_SKILLS_DIR = join(getClaudeConfigDir(), 'skills');
const OMC_LEARNED_DIR = join(CLAUDE_SKILLS_DIR, 'omc-learned');
const CLAUDE_SKILL_FILENAME = 'SKILL.md';

export interface UserSkillCompatEntry {
  skillName: string;
  sourceSkillPath: string;
}

function getCompatSkillDir(skillName: string): string {
  return join(CLAUDE_SKILLS_DIR, skillName);
}

function getCompatSkillPath(skillName: string): string {
  return join(getCompatSkillDir(skillName), CLAUDE_SKILL_FILENAME);
}

function isSameSkillContent(sourceSkillPath: string, targetSkillPath: string): boolean {
  try {
    return readFileSync(sourceSkillPath, 'utf-8') === readFileSync(targetSkillPath, 'utf-8');
  } catch {
    return false;
  }
}

function isCompatSymlinkTarget(sourceSkillPath: string, targetSkillPath: string): boolean {
  try {
    return lstatSync(targetSkillPath).isSymbolicLink()
      && readFileSync(sourceSkillPath, 'utf-8') === readFileSync(targetSkillPath, 'utf-8');
  } catch {
    return false;
  }
}

export function ensureClaudeCodeUserSkillCompat(
  skillName: string,
  sourceSkillPath: string
): boolean {
  const targetDir = getCompatSkillDir(skillName);
  const targetSkillPath = getCompatSkillPath(skillName);

  if (existsSync(targetSkillPath)) {
    return isCompatSymlinkTarget(sourceSkillPath, targetSkillPath)
      || isSameSkillContent(sourceSkillPath, targetSkillPath);
  }

  if (existsSync(targetDir)) {
    try {
      const existingEntries = readdirSync(targetDir);
      if (existingEntries.length > 0) {
        return false;
      }
    } catch {
      return false;
    }
  }

  mkdirSync(targetDir, { recursive: true });

  try {
    symlinkSync(sourceSkillPath, targetSkillPath);
    return true;
  } catch {
    try {
      writeFileSync(targetSkillPath, readFileSync(sourceSkillPath, 'utf-8'));
      return true;
    } catch {
      try {
        rmSync(targetDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup for partial compatibility dirs.
      }
      return false;
    }
  }
}

/**
 * The compat skill name of a file in the omc-learned directory, in either form the compat entries mirror:
 * `omc-learned/<name>.md` or `omc-learned/<name>/SKILL.md`. Null for any other path.
 */
export function omcLearnedCompatName(path: string): string | null {
  if (dirname(path) === OMC_LEARNED_DIR && path.endsWith('.md')) return basename(path, '.md');
  if (basename(path) === CLAUDE_SKILL_FILENAME && dirname(dirname(path)) === OMC_LEARNED_DIR) {
    return basename(dirname(path));
  }
  return null;
}

/** Removes the directory of a nested omc-learned skill after its file moved away. Does nothing when it is not empty. */
export function removeEmptyOmcLearnedSourceDir(path: string): void {
  const dir = dirname(path);
  if (dir === OMC_LEARNED_DIR) return;
  try {
    rmdirSync(dir);
  } catch {
    // Not empty, or already gone.
  }
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Removes the compat entry of a skill that was moved from `sourceSkillPath` to `archivedCopy`. The entry is removed
 * only while it is still the one ensureClaudeCodeUserSkillCompat made: a symlink to the source, or a file with the
 * archived bytes (the copy fallback where symlinks are refused).
 */
export function removeClaudeCodeUserSkillCompat(skillName: string, sourceSkillPath: string, archivedCopy: string): boolean {
  const targetDir = getCompatSkillDir(skillName);
  const targetSkillPath = getCompatSkillPath(skillName);
  const stats = lstatOrNull(targetSkillPath);
  if (!stats) return false;
  const isCompatEntry = stats.isSymbolicLink()
    ? resolve(dirname(targetSkillPath), readlinkSync(targetSkillPath)) === resolve(sourceSkillPath)
    : stats.isFile() && isSameSkillContent(archivedCopy, targetSkillPath);
  if (!isCompatEntry) return false;
  rmSync(targetSkillPath, { force: true });
  try {
    if (readdirSync(targetDir).length === 0) rmdirSync(targetDir);
  } catch {
    // The directory stays when it cannot be read or still holds other files.
  }
  return true;
}

export function listOmcLearnedUserSkills(): UserSkillCompatEntry[] {
  if (!existsSync(OMC_LEARNED_DIR)) {
    return [];
  }

  const entries: UserSkillCompatEntry[] = [];

  for (const entry of readdirSync(OMC_LEARNED_DIR, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      entries.push({
        skillName: basename(entry.name, '.md'),
        sourceSkillPath: join(OMC_LEARNED_DIR, entry.name),
      });
      continue;
    }

    if (!entry.isDirectory()) {
      continue;
    }

    const sourceSkillPath = join(OMC_LEARNED_DIR, entry.name, CLAUDE_SKILL_FILENAME);
    if (!existsSync(sourceSkillPath)) {
      continue;
    }

    entries.push({
      skillName: entry.name,
      sourceSkillPath,
    });
  }

  return entries;
}

export function syncOmcLearnedUserSkillsForClaudeCode(): string[] {
  const synced: string[] = [];

  for (const entry of listOmcLearnedUserSkills()) {
    if (ensureClaudeCodeUserSkillCompat(entry.skillName, entry.sourceSkillPath)) {
      synced.push(entry.skillName);
    }
  }

  return synced;
}
