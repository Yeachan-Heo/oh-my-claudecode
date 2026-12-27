import { InvalidArgumentError } from 'commander';
import { bindPullRequest, type GhRunner, unbindPullRequest } from '../../features/session-pr/bind.js';
import { parsePrNumber, parsePrReference, repositoryOf } from '../../features/session-pr/refs.js';
import { resolveToWorktreeRoot } from '../../lib/worktree-paths.js';
import {
  listPullRequestBindings,
  requireSessionPrSwitch,
  resolveSessionId,
} from '../../features/session-pr/store.js';

export interface PrCommandOptions {
  session?: string;
  cwd?: string;
  gh?: GhRunner;
}

export interface PrListOptions {
  session?: string;
  /** Bare pull request number, as typed on the command line. */
  pr?: string;
  cwd?: string;
}

/** Commander option parser for `--pr <number>`. */
export function parsePrNumberOption(value: string): number {
  try {
    return parsePrNumber(value);
  } catch (error) {
    throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
  }
}

function fail(error: unknown): number {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  return 1;
}

function requireSession(explicit: string | undefined): string {
  const sessionId = resolveSessionId(explicit);
  if (!sessionId) {
    throw new Error('No session id. Pass --session <id> or run inside a Claude Code session.');
  }
  return sessionId;
}

/** `omc pr bind <number|#N|url>`. */
export function prBindCommand(reference: string, options: PrCommandOptions = {}): number {
  try {
    requireSessionPrSwitch();
    const sessionId = requireSession(options.session);
    const parsed = parsePrReference(reference);
    const result = bindPullRequest({
      directory: options.cwd ?? resolveToWorktreeRoot(process.cwd()),
      sessionId,
      reference: parsed,
      gh: options.gh,
    });
    const { number, url } = result.binding;
    console.log(result.status === 'bound'
      ? `Bound pull request #${number} to session ${sessionId}: ${url}`
      : `Pull request #${number} already bound to session ${sessionId}: ${url}`);
    return 0;
  } catch (error) {
    return fail(error);
  }
}

/** `omc pr list [--session id] [--pr n]`. Prints one line per binding; nothing when there is none. */
export function prListCommand(options: PrListOptions = {}): number {
  try {
    requireSessionPrSwitch();
    const entries = listPullRequestBindings({
      directory: options.cwd ?? resolveToWorktreeRoot(process.cwd()),
      sessionId: options.session,
      prNumber: options.pr === undefined ? undefined : parsePrNumber(options.pr),
    });
    for (const { sessionId, binding } of entries) {
      console.log(`${sessionId}\t#${binding.number}\t${binding.state}\t${binding.url}`);
    }
    return 0;
  } catch (error) {
    return fail(error);
  }
}

/** `omc pr unbind <number|#N|url> [--session id]`. A number bound in two repositories needs the URL. */
export function prUnbindCommand(reference: string, options: PrCommandOptions = {}): number {
  try {
    requireSessionPrSwitch();
    const sessionId = requireSession(options.session);
    const parsed = parsePrReference(reference);
    const removed = unbindPullRequest({
      directory: options.cwd ?? resolveToWorktreeRoot(process.cwd()),
      sessionId,
      number: parsed.number,
      repository: parsed.target.startsWith('https://') ? repositoryOf(parsed.target) : undefined,
    });
    if (!removed) {
      throw new Error(`Pull request #${parsed.number} is not bound to session ${sessionId}`);
    }
    console.log(`Unbound pull request #${parsed.number} from session ${sessionId}`);
    return 0;
  } catch (error) {
    return fail(error);
  }
}
