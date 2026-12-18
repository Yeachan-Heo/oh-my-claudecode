/**
 * The build that SessionStart runs in a detached child (scripts/session-start.mjs, flag --semantic-index-build). It does
 * nothing unless OMC_SEMANTIC_INDEX is 1, so a session with the switch off embeds nothing and writes no index.
 */

import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { semanticIndexEnabled, readSemanticConfig } from './config.js';
import { buildIndex, type BuildResult } from './indexer.js';
import { semanticIndexDbPath } from './store.js';

export async function runBackgroundBuild(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BuildResult | null> {
  if (!semanticIndexEnabled(env)) return null;
  const root = validateWorkingDirectory(directory);
  return buildIndex({ root, dbPath: semanticIndexDbPath(root), config: readSemanticConfig(env) });
}
