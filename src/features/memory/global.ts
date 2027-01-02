/**
 * The global library: memory entries that hold for every project. They are kept in globalWikiDir(), in the wiki format of
 * project entries, and every write to them goes through the same wiki lock, history and undo as a project entry. The
 * project a global entry was saved from is kept only for its blacklist, and it is null only for the home directory and a
 * filesystem root, which are in no project.
 */

import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { globalWikiDir } from '../../hooks/wiki/memory-index.js';
import type { GlobalWiki } from '../../hooks/wiki/storage.js';
import { isHomeOrFilesystemRoot, resolveMemoryLocation } from '../../lib/memory-location.js';

/**
 * The global library that the directory writes to. With OMC_MEMORY=1 its project is the project root of the directory: the
 * directory itself for a folder outside git, or null for the home directory and a filesystem root, which are in no project.
 * A directory that cannot identify its project, such as a repository git cannot read, is refused; without the switch the home
 * directory is refused too.
 */
export function globalWikiOf(project: string): GlobalWiki {
  if (project.trim() === '') throw new Error('memory entries need a project directory, not an empty path');
  const wikiDir = globalWikiDir();
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) {
    if (memorySwitch('memory', process.env) && isHomeOrFilesystemRoot(project)) return { wikiDir, project: null };
    throw new Error(location.reason);
  }
  return { wikiDir, project: location.projectRoot };
}
