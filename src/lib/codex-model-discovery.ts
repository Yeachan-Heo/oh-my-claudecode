/**
 * Lists the models that the local `codex app-server` advertises, and whether the codex account is signed in.
 *
 * The client (`team/codex-app-server.ts`) talks to the app-server. This module asks it for `account/read` and then for
 * `model/list` (paged by `nextCursor`).
 * Protocol shape ported from openclaw (MIT): extensions/codex/src/app-server/models.ts and
 * docs/plugins/codex-harness-reference/model-discovery.md.
 *
 * A list shows the models the runtime advertises, not the models this account may use, so every result carries
 * `entitlement: 'unverified'`. The process is always stopped before the result is returned.
 */

import { BUILTIN_EXTERNAL_MODEL_DEFAULTS } from '../config/models.js';
import type { ExternalModelsDefaults } from '../shared/types.js';
import { type AppServerClient, RpcError, TimeoutError, withCodexAppServer } from '../team/codex-app-server.js';
import { resolveDefaultWorkerModel } from '../team/model-contract.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const AUTH_ERROR = /auth|login|log in|sign in|unauthori[sz]ed/i;

export type CodexDiscoveryReason = 'not_installed' | 'unauthorized' | 'timeout' | 'error';

export interface CodexModelEntry {
  /** The model slug that `model/list` reports (`model`, or `id` when `model` is empty). */
  id: string;
  /** Set only on the offline default, when codex could not be asked. It is not a model codex reported. */
  hint?: true;
}

export interface CodexModelDiscovery {
  models: CodexModelEntry[];
  /** A list does not prove that the account may use a model. Always `unverified`. */
  entitlement: 'unverified';
  /** Why no list was obtained. Absent when `models` comes from the app-server. */
  reason?: CodexDiscoveryReason;
  message?: string;
}

export interface CodexDiscoveryOptions {
  /** Program started with the `app-server` argument. Default: `codex` from PATH. */
  binary?: string;
  /** Overrides OMC_CODEX_DISCOVERY_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** The time limit for one discovery, from OMC_CODEX_DISCOVERY_TIMEOUT_MS (milliseconds, positive integer). */
export function codexDiscoveryTimeoutMs(): number {
  const raw = process.env.OMC_CODEX_DISCOVERY_TIMEOUT_MS?.trim() ?? '';
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

/** Asks the codex app-server for its models and the account state. Resolves on every outcome; never rejects. */
export async function discoverCodexModels(options: CodexDiscoveryOptions = {}): Promise<CodexModelDiscovery> {
  const timeoutMs = options.timeoutMs ?? codexDiscoveryTimeoutMs();
  try {
    return await withCodexAppServer({ binary: options.binary, timeoutMs }, listModels);
  } catch (error) {
    return failed(error, timeoutMs);
  }
}

/** The codex model used when no role names one: the configured or environment default, else the built-in default. */
export function codexDefaultModel(defaults?: ExternalModelsDefaults): string {
  return resolveDefaultWorkerModel('codex', process.env, defaults) ?? BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel;
}

/** True when the list names `model`. Null when no list was obtained (the result has a reason). */
export function codexModelListed(discovery: CodexModelDiscovery, model: string): boolean | null {
  if (discovery.reason !== undefined) return null;
  return discovery.models.some((entry) => entry.id === model);
}

async function listModels(client: AppServerClient): Promise<CodexModelDiscovery> {
  const account = (await client.request('account/read', {})) as { account?: unknown; requiresOpenaiAuth?: unknown } | null | undefined;
  const signedOut = !account || account.account == null;
  // A custom model provider answers account null with requiresOpenaiAuth false: its model list is still valid.
  if (signedOut && account?.requiresOpenaiAuth !== false) {
    return { models: [], entitlement: 'unverified', reason: 'unauthorized', message: 'codex reports no signed-in account' };
  }

  const models: CodexModelEntry[] = [];
  let cursor: string | null = null;
  do {
    const page = readModelPage(await client.request('model/list', { cursor }));
    models.push(...page.models);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { models, entitlement: 'unverified' };
}

function readModelPage(value: unknown): { models: CodexModelEntry[]; nextCursor: string | null } {
  const page = value as { data?: unknown; nextCursor?: unknown } | null;
  if (!page || !Array.isArray(page.data)) throw new RpcError('model/list response has no data array');
  const models = page.data.map((entry): CodexModelEntry => {
    const item = entry as { model?: unknown; id?: unknown } | null;
    const slug = typeof item?.model === 'string' && item.model.trim() !== '' ? item.model : item?.id;
    if (typeof slug !== 'string' || slug.trim() === '') throw new RpcError('model/list entry has no model id');
    return { id: slug };
  });
  const nextCursor = typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : null;
  return { models, nextCursor };
}

function failed(error: unknown, timeoutMs: number): CodexModelDiscovery {
  const entitlement = 'unverified';
  if (error instanceof TimeoutError) {
    return { models: [], entitlement, reason: 'timeout', message: `codex app-server did not answer within ${timeoutMs} ms` };
  }
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    return {
      models: [{ id: BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel, hint: true }],
      entitlement,
      reason: 'not_installed',
      message: 'codex CLI not found on PATH',
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof RpcError && AUTH_ERROR.test(message)) {
    return { models: [], entitlement, reason: 'unauthorized', message };
  }
  return { models: [], entitlement, reason: 'error', message };
}
