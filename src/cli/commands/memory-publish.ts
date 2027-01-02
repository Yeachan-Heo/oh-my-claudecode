/**
 * `omc memory publish obsidian|drain`: publishes the project's wiki pages to an Obsidian vault, and drains the queue the stores fill
 * while `OMC_MEMORY_PUBLISH=1`. Each command returns its exit code.
 */
import { resolve } from 'node:path';
import type { Command } from 'commander';
import { listPages, readPage } from '../../hooks/wiki/storage.js';
import { resolveSessionMemoryRoot } from '../../hooks/project-memory/root.js';
import { resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { claimDrain, releaseDrain } from '../../features/memory-publish/drainer.js';
import { outwardEntry, publishOffRecord } from '../../features/memory-publish/guard.js';
import { OBSIDIAN_MAX_PAGES, publishObsidianPages, type ObsidianPage, type ObsidianPublishResult } from '../../features/memory-publish/obsidian.js';
import { drainMemorySwitch, listPublishQueue, missingExcludedPaths, projectSegment, publishQueueDir } from '../../features/memory-publish/queue.js';
import { runMemoryPublishDrain } from '../../features/memory-publish/run.js';
import { commandMemoryRoot } from './memory.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The memory root a publish command addresses: the one the stores queue into, as every other memory command resolves it. Without
 * --project that is commandMemoryRoot; with --project it is the same resolution for that directory. A refused location prints its
 * reason and gives null, so the caller stops before it creates any file.
 */
function publishRootOf(project: string | undefined): string | null {
  if (project === undefined) return commandMemoryRoot(() => resolveSessionStateAnchor(process.cwd()));
  const directory = resolve(project);
  if (!memorySwitch('memory', process.env)) return resolveSessionStateAnchor(directory);
  const session = resolveSessionMemoryRoot(directory);
  if (session.ok) return session.root;
  console.error(`Memory location refused: ${session.reason}`);
  return null;
}

export interface MemoryPublishObsidianOptions {
  vault?: string;
  source?: string;
  /** Comma-separated wiki filenames; without it every page of the project is published. */
  pages?: string;
  project?: string;
}

/** `omc memory publish obsidian --vault <abs> --source <label> [--pages a.md,b.md]`: prints the created and skipped note names. */
export async function memoryPublishObsidianCommand(options: MemoryPublishObsidianOptions): Promise<number> {
  try {
    if (options.vault === undefined) throw new Error('--vault <absolute path> is required');
    if (options.source === undefined) throw new Error('--source <label> is required');
    const project = publishRootOf(options.project);
    if (project === null) return 1;
    if (publishOffRecord()) throw new Error('this session is off-record: nothing is published');
    const vault = options.vault;
    const source = options.source;
    const projectName = project.split(/[\\/]/).filter(Boolean).pop() ?? project;
    const projectFolder = projectSegment(project);
    // skipUnreadable: a page without readable frontmatter is left out with a warning; otherwise it fails the call.
    const pagesOf = (names: string[], skipUnreadable: boolean): ObsidianPage[] => names.flatMap(name => {
      const page = readPage(project, name);
      if (page === null) {
        if (skipUnreadable) {
          console.error(`skipped ${name}: it has no readable frontmatter`);
          return [];
        }
        throw new Error(`no readable wiki page ${name}`);
      }
      const note = outwardEntry(project, {
        key: page.filename,
        title: page.frontmatter.title,
        project: projectName,
        projectFolder,
        body: page.content,
        tags: page.frontmatter.tags,
        sources: page.frontmatter.sources,
        created: page.frontmatter.created,
      });
      if (note === null) {
        console.error(`held back ${name}: it must not leave this computer`);
        return [];
      }
      return [note];
    });
    const result: ObsidianPublishResult = { created: [], skipped: [] };
    const publish = (names: string[], skipUnreadable: boolean): void => {
      const pages = pagesOf(names, skipUnreadable);
      if (pages.length === 0) return;
      const part = publishObsidianPages(vault, source, pages);
      result.created.push(...part.created);
      result.skipped.push(...part.skipped);
    };
    if (options.pages === undefined) {
      // Without --pages every page of the project is published, in batches of the most one call takes.
      const names = listPages(project);
      if (names.length === 0) throw new Error('the project has no wiki pages to publish');
      for (let start = 0; start < names.length; start += OBSIDIAN_MAX_PAGES) publish(names.slice(start, start + OBSIDIAN_MAX_PAGES), true);
    } else {
      const names = options.pages.split(',').map(name => name.trim()).filter(Boolean);
      if (names.length < 1 || names.length > OBSIDIAN_MAX_PAGES) {
        throw new Error(`publish 1 to ${OBSIDIAN_MAX_PAGES} pages per call (got ${names.length})`);
      }
      publish(names, false);
    }
    console.log(JSON.stringify(result));
    return 0;
  } catch (error) {
    console.error(`memory publish obsidian failed: ${errorMessage(error)}`);
    return 1;
  }
}

export interface MemoryPublishDrainOptions {
  project?: string;
}

/**
 * With OMC_MEMORY=1 the queue is the memory state of the project. Entries a hook wrote in the directory with the switch off stay in the
 * queue of that directory, which a drain run from another folder does not read. A drain run in that folder, or with --project set to it, names that queue and its count, and the folder to send them from, once.
 * With the switch off, folders outside git share one queue in ~/.omc, so the command it names sends all of that queue.
 */
function warnOlderQueue(directory: string, project: string): void {
  if (!memorySwitch('memory', process.env)) return;
  const older = { ...process.env, OMC_MEMORY: '0' };
  const olderRoot = resolveSessionStateAnchor(directory, older);
  const olderDir = publishQueueDir(olderRoot, older);
  if (olderDir === publishQueueDir(project, process.env)) return;
  const count = listPublishQueue(olderRoot, older).length;
  if (count === 0) return;
  console.error(`warning: ${olderDir} holds ${count} queued entries that this drain does not read`);
  console.error(`warning: to send them, run in ${olderRoot}: OMC_MEMORY=0 omc memory publish drain (PowerShell: $env:OMC_MEMORY = '0'; omc memory publish drain; Remove-Item Env:OMC_MEMORY)`);
}

/**
 * `omc memory publish drain`: drains the queue of the project now, in this process. The project is the one of --project when it is given,
 * else the process directory. OMC_MEMORY from settings.json is set before this runs (applySettingsMemorySwitch).
 */
export async function memoryPublishDrainCommand(options: MemoryPublishDrainOptions): Promise<number> {
  // A typing error in an excluded path leaves the project it means published.
  const missing = missingExcludedPaths();
  if (missing.length > 0) console.error(`warning: OMC_MEMORY_PUBLISH_EXCLUDE names paths that do not exist: ${missing.join(', ')}`);
  const directory = resolve(options.project ?? process.cwd());
  const project = publishRootOf(options.project);
  if (project === null) return 1;
  try {
    warnOlderQueue(directory, project);
  } catch (error) {
    // The older queue is only a hint: a failure to look for it must not stop the drain of this queue.
    console.error(`warning: could not look for an older publish queue: ${errorMessage(error)}`);
  }
  if (!claimDrain(project)) {
    console.log('another publish drain of this project is running');
    return 0;
  }
  try {
    const report = await runMemoryPublishDrain(project, process.env, directory);
    console.log(`published ${report.published}, skipped ${report.skipped}`);
    // A held entry is a security hold, not a failure: it stays queued and the exit code stays 0.
    if (report.held.length > 0) console.log(`held ${report.held.length}, they stay queued`);
    for (const hold of report.held) console.log(`${hold.sink} held ${hold.key}: ${hold.reason}`);
    for (const [sink, reason] of Object.entries(report.stopped)) console.log(`${sink} stopped: ${reason}`);
    return Object.keys(report.stopped).length > 0 ? 1 : 0;
  } catch (error) {
    console.error(`memory publish drain failed: ${errorMessage(error)}`);
    return 1;
  } finally {
    releaseDrain(project);
  }
}

/**
 * Sets OMC_MEMORY from the user's settings.json when the shell does not set it. index.ts registers it as the preAction hook of the memory
 * command, so every `omc memory` subcommand addresses the same memory as the hooks before it runs.
 */
export function applySettingsMemorySwitch(): void {
  const fromSettings = drainMemorySwitch();
  if (fromSettings !== undefined) process.env.OMC_MEMORY = fromSettings;
}

/** Registers `omc memory publish obsidian|drain` under the memory command. */
export function registerMemoryPublishCommands(memoryCmd: Command): void {
  const publishCmd = memoryCmd
    .command('publish')
    .description('Publish memory to outside notebooks (Obsidian, and the queue of the switched-on sinks)');

  publishCmd
    .command('obsidian')
    .description('Write the project wiki pages as notes into an Obsidian vault; existing notes are skipped')
    .requiredOption('--vault <path>', 'The vault folder (absolute; it must hold a .obsidian directory)')
    .requiredOption('--source <label>', 'A label for this computer: lowercase letters, digits, underscores, hyphens')
    .option('--pages <names>', `Wiki filenames to publish, comma-separated (1 to ${OBSIDIAN_MAX_PAGES}); default: all pages, in batches`)
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action(async (options: MemoryPublishObsidianOptions) => {
      process.exitCode = await memoryPublishObsidianCommand(options);
    });

  publishCmd
    .command('drain')
    .description('Publish the queued entries of this project to the sinks that are switched on')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action(async (options: MemoryPublishDrainOptions) => {
      process.exitCode = await memoryPublishDrainCommand(options);
    });
}
