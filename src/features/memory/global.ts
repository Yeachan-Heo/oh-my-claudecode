/**
 * The global library: memory entries that hold for every project. They are kept in globalWikiDir(), in the wiki format of
 * project entries, and every write to them goes through the same wiki lock, history and undo as a project entry. The
 * project a global entry was saved from is kept only for its blacklist.
 */

import { globalWikiDir } from '../../hooks/wiki/memory-index.js';
import type { GlobalWiki } from '../../hooks/wiki/storage.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';

/** The global library that the project of a directory writes to. Refuses a directory that cannot identify one project. */
export function globalWikiOf(project: string): GlobalWiki {
  if (project.trim() === '') throw new Error('memory entries need a project directory, not an empty path');
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new Error(location.reason);
  return { wikiDir: globalWikiDir(), project: location.projectRoot };
}
