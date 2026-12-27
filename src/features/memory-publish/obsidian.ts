/**
 * Publishes wiki pages as Markdown notes into an Obsidian vault, under `<vault>/OMC/<source>/`. A note that already exists is never
 * replaced, so edits made in Obsidian survive a repeat. A note is completed in a temporary file and then linked into place with
 * `link(2)`, which fails instead of overwriting. The design follows claude-mem's Obsidian export (`scripts/export-obsidian.ts`,
 * Apache-2.0): a fenced text block for the body, the existing note always skipped, no overwrite.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { PublishResult, PublishSink } from './drain.js';
import { projectSegment, type PublishEntry } from './queue.js';

/** Most pages one call publishes from the command line. The queue has no such limit: it publishes entry by entry. */
export const OBSIDIAN_MAX_PAGES = 100;

const SOURCE_LABEL = /^[a-z0-9_-]{1,64}$/;
const PAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.md$/;

export interface ObsidianPage {
  /** Wiki filename such as `auth.md`, or a note key. */
  key: string;
  title: string;
  /** The project name, not its path. */
  project: string;
  /** Folder of the project under the source folder, so two projects with one page name stay apart. Absent: the source folder itself. */
  projectFolder?: string;
  body: string;
  tags: string[];
  sources: string[];
  created: string;
}

export interface ObsidianPublishResult {
  created: string[];
  skipped: string[];
}

/** One fence longer than any run of backticks in the body, so the body cannot close it. */
function fenceFor(body: string): string {
  let longest = 2;
  for (const run of body.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return '`'.repeat(longest + 1);
}

function noteText(page: ObsidianPage, source: string): string {
  const fence = fenceFor(page.body);
  const body = page.body.endsWith('\n') ? page.body : `${page.body}\n`;
  return [
    '---',
    `title: ${JSON.stringify(page.title)}`,
    `source: ${JSON.stringify(source)}`,
    `project: ${JSON.stringify(page.project)}`,
    `page: ${JSON.stringify(page.key)}`,
    '---',
    '',
    `${fence}text`,
    body + fence,
    '',
  ].join('\n');
}

/** A directory that is not a link: it either does not exist yet or is a real directory. */
function ensureRealDirectory(path: string): void {
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`${path} is a link; choose a regular folder in the vault`);
    if (!stat.isDirectory()) throw new Error(`${path} is not a directory`);
    return;
  }
  mkdirSync(path);
}

/**
 * Writes the pages as notes under `<vault>/OMC/<source>/`. Each page is created, or skipped when its note already exists. Throws before
 * writing anything when the vault or the folder is not one this export may write into.
 */
export function publishObsidianPages(vault: string, source: string, pages: ObsidianPage[]): ObsidianPublishResult {
  if (!isAbsolute(vault)) throw new Error('the vault path must be absolute');
  if (!SOURCE_LABEL.test(source)) throw new Error('the source label takes lowercase letters, digits, underscores and hyphens');
  const config = join(vault, '.obsidian');
  if (!existsSync(config) || !lstatSync(config).isDirectory()) throw new Error(`${vault} is not an Obsidian vault (no .obsidian directory)`);
  for (const page of pages) {
    if (!PAGE_NAME.test(noteName(page.key))) throw new Error(`invalid page name: ${page.key}`);
    if (page.projectFolder !== undefined && !SOURCE_LABEL.test(page.projectFolder)) throw new Error(`invalid project folder: ${page.projectFolder}`);
  }

  const omc = join(vault, 'OMC');
  const folder = join(omc, source);
  ensureRealDirectory(omc);
  ensureRealDirectory(folder);

  const result: ObsidianPublishResult = { created: [], skipped: [] };
  for (const page of pages) {
    const pageFolder = page.projectFolder === undefined ? folder : join(folder, page.projectFolder);
    if (pageFolder !== folder) ensureRealDirectory(pageFolder);
    const name = noteName(page.key);
    const destination = join(pageFolder, name);
    if (existsSync(destination)) {
      result.skipped.push(name);
      continue;
    }
    const temporary = join(pageFolder, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(temporary, noteText(page, source), { flag: 'wx' });
    try {
      linkSync(temporary, destination);
      result.created.push(name);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        result.skipped.push(name);
      } else if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'EOPNOTSUPP') {
        throw new Error(`the vault filesystem does not support hard links (${code}); publish to another folder`);
      } else {
        throw error;
      }
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  return result;
}

function noteName(key: string): string {
  return key.endsWith('.md') ? key : `${key}.md`;
}

/** The queue sink: each queued entry becomes one note. A vault that is refused stops the sink; the entries stay queued. */
export function createObsidianSink(options: { vault: string; source: string }): PublishSink {
  return {
    name: 'obsidian',
    async publish(entry: PublishEntry): Promise<PublishResult> {
      if (!PAGE_NAME.test(noteName(entry.key))) return { kind: 'skip', reason: 'the entry key is not a page name' };
      try {
        const page: ObsidianPage = {
          key: entry.key,
          title: entry.title,
          project: basenameOf(entry.project),
          projectFolder: projectSegment(entry.project),
          body: entry.body,
          tags: entry.tags,
          sources: entry.sources,
          created: entry.created,
        };
        publishObsidianPages(options.vault, options.source, [page]);
        return { kind: 'done' };
      } catch (error) {
        return { kind: 'stop', reason: error instanceof Error ? error.message : 'unknown error' };
      }
    },
  };
}

function basenameOf(project: string): string {
  return project.split(/[\\/]/).filter(Boolean).pop() ?? project;
}
