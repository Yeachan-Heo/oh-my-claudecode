import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';

import { getCodexConfigPath } from '../../installer/mcp-registry.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { readBytesOrNull } from './files.js';
import type {
  MigrationFileWrite,
  MigrationItem,
  MigrationPlanOptions,
  MigrationScope,
  MigrationSource,
} from './types.js';

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const PLAIN_VALUE = /^[A-Za-z0-9 ._/()-]+$/;

function frontmatterLine(key: string, value: string): string {
  return `${key}: ${PLAIN_VALUE.test(value) ? value : JSON.stringify(value)}`;
}

function headingOf(body: string): string | undefined {
  const match = /^#\s+(.+?)\s*$/m.exec(body);
  return match?.[1];
}

/**
 * Makes sure a command or skill has `name` and `description` in its frontmatter.
 * A missing name comes from the file name; a missing description comes from the
 * first heading, or the name when there is none.
 */
export function withFrontmatter(source: string, name: string): string {
  // A byte order mark (common on Windows) would hide the frontmatter from the match below, so a second one would be added.
  const text = source.replace(/^\uFEFF/, '');
  const match = FRONTMATTER.exec(text);
  const body = match ? text.slice(match[0].length) : text;
  const description = headingOf(body) ?? name;

  if (!match) {
    return `---\n${frontmatterLine('name', name)}\n${frontmatterLine('description', description)}\n---\n\n${text}`;
  }

  const block = match[1];
  const keys = new Set(block.split(/\r?\n/).map(line => line.split(':')[0].trim()));
  const missing: string[] = [];
  if (!keys.has('name')) missing.push(frontmatterLine('name', name));
  if (!keys.has('description')) missing.push(frontmatterLine('description', description));
  if (missing.length === 0) {
    return text;
  }
  return `---\n${[block, ...missing].join('\n')}\n---\n${text.slice(match[0].length)}`;
}

/** Where commands and skills land for a scope: the project's .claude/ or Claude's config dir. */
function targetRoot(scope: MigrationScope, projectRoot: string, kind: 'commands' | 'skills'): string {
  return scope === 'user'
    ? join(getClaudeConfigDir(), kind)
    : join(projectRoot, '.claude', kind);
}

/** Sources and their native scope. An item is planned only when its native scope is the requested one. */
function sourcesFor(from: MigrationSource, scope: MigrationScope, projectRoot: string): {
  prompts: string | null;
  skills: string | null;
} {
  if (from === 'codex') {
    const codexHome = dirname(getCodexConfigPath());
    return scope === 'user'
      ? { prompts: join(codexHome, 'prompts'), skills: join(codexHome, 'skills') }
      : { prompts: null, skills: join(projectRoot, '.agents', 'skills') };
  }
  return scope === 'project'
    ? { prompts: join(projectRoot, '.cursor', 'commands'), skills: null }
    : { prompts: null, skills: null };
}

/** Whether the path is a symbolic link. A path that does not exist, or cannot be read, is not one. */
function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The writes a target still needs. A file with the same bytes is not written. A file that is missing is added; a file with different
 * bytes is a conflict. The action is 'conflict' when any file differs, 'add' when the rest are missing, and 'skip-identical' when none
 * is left to write.
 */
function pendingWrites(writes: MigrationFileWrite[]): { action: 'add' | 'skip-identical' | 'conflict'; pending: MigrationFileWrite[] } {
  const pending: MigrationFileWrite[] = [];
  let differs = false;
  for (const write of writes) {
    const current = readBytesOrNull(write.path);
    if (current !== null && current.equals(write.content)) continue;
    pending.push(write);
    if (current !== null) differs = true;
  }
  if (pending.length === 0) return { action: 'skip-identical', pending };
  return { action: differs ? 'conflict' : 'add', pending };
}

export function fileItem(
  base: Pick<MigrationItem, 'kind' | 'origin' | 'scope' | 'source'>,
  name: string,
  target: string,
  writes: MigrationFileWrite[],
): MigrationItem {
  // A file with the same bytes is never written, so a symbolic link holding them is compatible. Only a link that has to be written
  // is left as it is: a rewrite would replace the link with a copy, as for CLAUDE.md.
  const { action, pending } = pendingWrites(writes);
  if (pending.some(write => isSymbolicLink(write.path))) {
    return { ...base, name, target, action: 'skip-symlink', reason: 'the target is a symbolic link and is not rewritten' };
  }
  const reason = action === 'conflict' ? 'a file with this name exists and differs' : undefined;
  return {
    ...base,
    name,
    target,
    action,
    ...(reason ? { reason } : {}),
    ...(action === 'skip-identical' ? {} : { writes: pending }),
  };
}

function planPromptDir(
  base: { origin: MigrationSource; scope: MigrationScope },
  sourceDir: string,
  targetDir: string,
): MigrationItem[] {
  if (!existsSync(sourceDir)) {
    return [{ kind: 'command', action: 'source-missing', origin: base.origin, scope: base.scope, source: sourceDir, reason: 'directory not found' }];
  }

  const items: MigrationItem[] = [];
  for (const entry of readdirSync(sourceDir).sort()) {
    if (!entry.endsWith('.md')) continue;
    const path = join(sourceDir, entry);
    const name = entry.slice(0, -'.md'.length);
    if (lstatSync(path).isSymbolicLink()) {
      items.push({ kind: 'command', action: 'skip-symlink', origin: base.origin, scope: base.scope, name, source: path, reason: 'symbolic links are not followed' });
      continue;
    }
    const content = Buffer.from(withFrontmatter(readFileSync(path, 'utf-8'), name), 'utf-8');
    const target = join(targetDir, entry);
    items.push(fileItem(
      { kind: 'command', origin: base.origin, scope: base.scope, source: path },
      name,
      target,
      [{ path: target, content }],
    ));
  }
  return items;
}

function listFilesRecursive(dir: string, relative = ''): { files: string[]; links: string[] } {
  const files: string[] = [];
  const links: string[] = [];
  for (const entry of readdirSync(join(dir, relative)).sort()) {
    const rel = relative ? join(relative, entry) : entry;
    const stat = lstatSync(join(dir, rel));
    if (stat.isSymbolicLink()) {
      links.push(rel);
    } else if (stat.isDirectory()) {
      const nested = listFilesRecursive(dir, rel);
      files.push(...nested.files);
      links.push(...nested.links);
    } else if (stat.isFile()) {
      files.push(rel);
    }
  }
  return { files, links };
}

function planSkillDir(
  base: { origin: MigrationSource; scope: MigrationScope },
  sourceDir: string,
  targetDir: string,
): MigrationItem[] {
  if (!existsSync(sourceDir)) {
    return [{ kind: 'skill', action: 'source-missing', origin: base.origin, scope: base.scope, source: sourceDir, reason: 'directory not found' }];
  }

  const items: MigrationItem[] = [];
  for (const entry of readdirSync(sourceDir).sort()) {
    const dir = join(sourceDir, entry);
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink()) {
      items.push({ kind: 'skill', action: 'skip-symlink', origin: base.origin, scope: base.scope, name: entry, source: dir, reason: 'symbolic links are not followed' });
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (!existsSync(join(dir, 'SKILL.md'))) {
      items.push({ kind: 'skill', action: 'source-missing', origin: base.origin, scope: base.scope, name: entry, source: dir, reason: 'no SKILL.md' });
      continue;
    }

    const { files, links } = listFilesRecursive(dir);
    const skillTarget = join(targetDir, entry);
    const writes: MigrationFileWrite[] = files.map(rel => {
      const bytes = readFileSync(join(dir, rel));
      const content = rel === 'SKILL.md'
        ? Buffer.from(withFrontmatter(bytes.toString('utf-8'), entry), 'utf-8')
        : bytes;
      // The executable bits of a copied script are kept: a skill that runs its script directly needs them.
      return { path: join(skillTarget, rel), content, mode: statSync(join(dir, rel)).mode & 0o777 };
    });
    items.push(fileItem(
      { kind: 'skill', origin: base.origin, scope: base.scope, source: dir },
      entry,
      skillTarget,
      writes,
    ));
    for (const link of links) {
      items.push({
        kind: 'skill',
        action: 'skip-symlink',
        origin: base.origin,
        scope: base.scope,
        name: `${entry}/${link}`,
        source: join(dir, link),
        reason: 'symbolic links are not followed',
      });
    }
  }
  return items;
}

/** Commands and skills, planned from the sources native to the requested scope. */
export function planFileItems(options: MigrationPlanOptions): MigrationItem[] {
  const { from, scope, projectRoot } = options;
  const sources = sourcesFor(from, scope, projectRoot);
  const base = { origin: from, scope };
  const items: MigrationItem[] = [];
  if (sources.prompts) {
    items.push(...planPromptDir(base, sources.prompts, targetRoot(scope, projectRoot, 'commands')));
  }
  if (sources.skills) {
    items.push(...planSkillDir(base, sources.skills, targetRoot(scope, projectRoot, 'skills')));
  }
  return items;
}
