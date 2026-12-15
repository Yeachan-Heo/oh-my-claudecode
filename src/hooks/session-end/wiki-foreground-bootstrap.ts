import { sealWikiManifest } from './cleanup-manifest.js';
import { buildWikiSessionEndCaptureIntent } from '../wiki/session-hooks.js';
import { resolveToWorktreeRoot } from '../../lib/worktree-paths.js';

export interface WikiSessionEndBootstrapInput { session_id: string; cwd: string; }
export interface WikiSessionEndBootstrapResult { continue: true; }

/**
 * Wiki SessionEnd producer: no foreground lock or wiki write, it only seals a
 * durable capture/no-op intent. The SessionEnd hook (scripts/session-end.mjs)
 * calls it before its own bootstrap, which starts the one worker for both.
 *
 * Lives outside `index.ts` for the same reason as `foreground-bootstrap.ts`:
 * the SessionEnd hook runs inside run.cjs's SessionEnd budget (half of the
 * hook's manifest timeout), and importing the full SessionEnd module graph there
 * timed the hook out before the intent was sealed.
 */
export async function publishWikiSessionEndBootstrap(input: WikiSessionEndBootstrapInput): Promise<WikiSessionEndBootstrapResult> {
  const directory = resolveToWorktreeRoot(input.cwd);
  const intent = buildWikiSessionEndCaptureIntent({ cwd: directory, session_id: input.session_id });
  sealWikiManifest(directory, input.session_id, intent ? { ...intent } : undefined);
  return { continue: true };
}

export default publishWikiSessionEndBootstrap;
