/**
 * The global library: memory entries that hold for every project. They are kept in globalWikiDir(), in the wiki format of
 * project entries, and every write to them goes through the same wiki lock, history and undo as a project entry. The
 * project a global entry was saved from is kept only for its blacklist.
 *
 * memory_save never writes a global entry without a preview: the preview returns a token of its place and text, and the save
 * repeats it. The functions here do not check the token; the tool does.
 */

import { sha256Hex } from '../../hooks/wiki/history.js';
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

/**
 * The token of a preview of a global entry: the wiki directory it would go to and the title and content it would have. A
 * global save names the token of the preview of the same text, so it is refused without one.
 */
export function globalPreviewToken(wikiDir: string, draft: { title: string; content: string }): string {
  return sha256Hex(JSON.stringify([wikiDir, draft.title, draft.content]));
}
