/**
 * `omc wish` - the open wishes of this project, and closing them (opt-in: OMC_WISHLIST=1).
 */
import { openWishes, setWishStatus } from '../../../scripts/lib/wishlist.mjs';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';

export interface WishOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface WishCommandResult {
  code: number;
  stdout: string;
}

const OFF_NOTICE = 'omc wish is off: set OMC_WISHLIST=1 to keep and list wishes';

/** The omc root of the project of `cwd`, found from its git root the way `omc km` finds it (a subdirectory is not a root). */
function projectOmcRoot(cwd: string, env: NodeJS.ProcessEnv): string {
  const worktreeRoot = (env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd)) ?? cwd;
  return getOmcRoot(worktreeRoot, env);
}

/** An unreadable or damaged wishes file: one clean line and exit 1 in place of a stack trace. */
function wishFileFailure(error: unknown): WishCommandResult {
  const detail = error instanceof Error ? error.message : String(error);
  return { code: 1, stdout: `omc wish: cannot read or write the wishes file: ${detail}` };
}

/** The open wishes of the project of `cwd`: one line each, or the JSON list. */
export function wishListCommand(args: { json?: boolean }, options: WishOptions = {}): WishCommandResult {
  const env = options.env ?? process.env;
  if (env.OMC_WISHLIST !== '1') return { code: 1, stdout: OFF_NOTICE };

  try {
    const wishes = openWishes(projectOmcRoot(options.cwd ?? process.cwd(), env));
    if (args.json) return { code: 0, stdout: JSON.stringify(wishes, null, 2) };
    if (wishes.length === 0) return { code: 0, stdout: '(no open wishes)' };
    return {
      code: 0,
      stdout: wishes.map((wish) => `${wish.wish_key}  ${wish.kind}  ${wish.text}  [${wish.evidence}]`).join('\n'),
    };
  } catch (error) {
    return wishFileFailure(error);
  }
}

/** Marks the wish of `wishKey` done or dropped. Exits 1 when no wish has that key. */
export function wishStatusCommand(
  wishKey: string,
  status: 'done' | 'dropped',
  options: WishOptions = {},
): WishCommandResult {
  const env = options.env ?? process.env;
  if (env.OMC_WISHLIST !== '1') return { code: 1, stdout: OFF_NOTICE };

  try {
    const updated = setWishStatus(projectOmcRoot(options.cwd ?? process.cwd(), env), wishKey, status);
    if (!updated) return { code: 1, stdout: `No wish named ${wishKey}.` };
    return { code: 0, stdout: `Wish ${wishKey} is ${status}.` };
  } catch (error) {
    return wishFileFailure(error);
  }
}
