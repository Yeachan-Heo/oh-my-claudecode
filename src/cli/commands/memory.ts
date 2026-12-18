/**
 * `omc memory` subcommands for the memory index (E03-01). Each command takes the
 * project root and a logger, so tests can call it without a process.
 */

import { existsSync, rmSync } from 'fs';
import { deletePage, getWikiDir, listPages, readPage } from '../../hooks/wiki/storage.js';
import {
  collectMemoryDocs,
  memoryIndexEnabled,
  memoryIndexPath,
  memoryIndexProbe,
  memoryVectorState,
  openMemoryIndex,
  searchMemoryWiki,
  type MemoryKind,
} from '../../hooks/wiki/memory-index.js';

interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

const KINDS: MemoryKind[] = ['wiki', 'note', 'directive', 'notepad'];

/** `omc memory status`: the switch, the index file, the document counts and the vector state. */
export async function memoryStatusCommand(root: string, logger: LoggerLike = console): Promise<number> {
  const dbPath = memoryIndexPath(root);
  const vectors = memoryVectorState(root);
  logger.log(`OMC_MEMORY_INDEX: ${memoryIndexEnabled() ? 'on' : 'off'}`);
  logger.log(`index: ${dbPath} (${existsSync(dbPath) ? 'present' : 'absent'})`);
  logger.log(`searched root: ${root}`);
  logger.log(`scope: ${process.env.OMC_MEMORY_SCOPE?.trim() || 'project'}`);
  logger.log(`vectors: ${vectors.state === 'off' ? 'off'
    : vectors.state === 'paused' ? `paused (stored ${vectors.model}, configured ${vectors.configuredModel})`
      : vectors.state === 'empty' ? `empty (configured ${vectors.configuredModel})`
        : vectors.model ?? 'off'}`);
  return 0;
}

/** `omc memory index [--force]`: build or refresh the index, print the counts. */
export async function memoryIndexCommand(
  root: string,
  options: { force?: boolean },
  logger: LoggerLike = console,
): Promise<number> {
  const store = await openMemoryIndex(root, { force: options.force === true });
  try {
    const count = store.db.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number };
    logger.log(`indexed ${count.n} documents at ${memoryIndexPath(root)}`);
  } finally {
    store.close();
  }
  return 0;
}

/** `omc memory reset`: delete the index file. The wiki pages and the notes stay. */
export async function memoryResetCommand(root: string, logger: LoggerLike = console): Promise<number> {
  const dbPath = memoryIndexPath(root);
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(path, { force: true });
  logger.log(`removed ${dbPath}`);
  return 0;
}

/**
 * `omc memory search <query> [--kind ...] [--limit n] [--json]`: keyword and, when
 * configured, vector search over the chosen kinds. The results carry the kind of each hit.
 */
export async function memorySearchCommand(
  root: string,
  query: string,
  options: { kinds?: string[]; limit?: number; json?: boolean },
  logger: LoggerLike = console,
): Promise<number> {
  const kinds = (options.kinds ?? KINDS as string[]).filter((k): k is MemoryKind => KINDS.includes(k as MemoryKind));
  const search = await searchMemoryWiki(root, query, { kinds, limit: options.limit ?? 10 });
  if (search === null) {
    logger.error('memory index is unavailable; run `omc memory diagnose`');
    return 1;
  }
  const hits = search.matches.map(match => ({
    kind: match.doc.kind,
    id: match.doc.id,
    title: match.doc.title,
    score: match.score,
    citation: match.citation,
  }));
  if (options.json) {
    logger.log(JSON.stringify(hits));
    return 0;
  }
  if (search.vectorPaused) logger.log('vector_paused: true');
  if (hits.length === 0) logger.log(`No memory matches "${query}".`);
  for (const hit of hits) logger.log(`${hit.kind}  ${hit.id}  ${hit.title}  (score ${hit.score})`);
  return 0;
}

/**
 * `omc memory forget --session <id> [--dry-run]`: delete the wiki pages whose
 * sources are all this session. A page that another session also contributed to stays.
 */
export async function memoryForgetCommand(
  root: string,
  options: { session: string; dryRun?: boolean },
  logger: LoggerLike = console,
): Promise<number> {
  const doomed = listPages(root).filter((filename) => {
    const page = readPage(root, filename);
    if (!page) return false;
    const sources = page.frontmatter.sources;
    return sources.length > 0 && sources.every(source => source === options.session);
  });
  if (doomed.length === 0) {
    logger.log(`No pages come only from session ${options.session}.`);
    return 0;
  }
  for (const filename of doomed) {
    if (options.dryRun) {
      logger.log(`would delete ${filename}`);
    } else {
      deletePage(root, filename);
      logger.log(`deleted ${filename}`);
    }
  }
  return 0;
}

/** `omc memory diagnose`: whether the index can run, and why not. Never prints an embedding key. */
export async function memoryDiagnoseCommand(root: string, logger: LoggerLike = console): Promise<number> {
  const probe = memoryIndexProbe(root);
  if (probe.ok) {
    logger.log('better-sqlite3: ok');
    logger.log('FTS5: ok');
  } else {
    logger.log(`better-sqlite3 or FTS5: no (${probe.reason})`);
    logger.log('fix: npm rebuild better-sqlite3 (or reinstall with build tools available)');
  }
  const vectors = memoryVectorState(root);
  logger.log(`vectors: ${vectors.state}${vectors.configuredModel ? ` (model ${vectors.configuredModel})` : ''}`);
  logger.log(`wiki directory: ${getWikiDir(root)}`);
  logger.log(`documents: ${(await collectMemoryDocs(root)).length}`);
  return probe.ok ? 0 : 1;
}
