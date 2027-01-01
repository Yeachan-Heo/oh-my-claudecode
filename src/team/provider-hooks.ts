/**
 * Status hooks for team workers. Installs the OMC hook script into a Codex home's hooks.json and asks Codex, over its
 * app-server, to trust the hooks, so they run without a review prompt. Cursor's hooks.json needs no trust step, so its
 * install only writes the file. Each command returns a result and does not throw.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { TimeoutError, withCodexAppServer, type AppServerClient } from './codex-app-server.js';
import { resolveCliBinaryPath } from './model-contract.js';
import {
  installHookScript,
  planHookInstall,
  planHookRemoval,
  restoreHookFile,
  writeHookFile,
  type HookFileEdit,
} from './provider-hooks-file.js';
import { shellQuote } from './tmux-session.js';

export interface CodexHooksOptions {
  /** Codex home whose hooks.json is changed. */
  codexHome: string;
  /** Codex program started with `app-server`. Default: `codex` on PATH. */
  binary?: string;
  /** Time limit for the app-server session. Default: 10 s. */
  timeoutMs?: number;
}

/** Outcome of a Codex hooks command. `ok: false` makes the command exit with 1. */
export interface CodexHooksResult {
  ok: boolean;
  message: string;
}

interface AppServerHook {
  key: string;
  eventName: string;
  command: string;
  /** The command Codex runs on Windows, when the hook has one. */
  commandWindows: string | undefined;
  currentHash: string;
  trustStatus: string;
}

const HOOK_SCRIPT_NAME = 'provider-state-hook.mjs';
const DEFAULT_TIMEOUT_MS = 10_000;
const HOOK_TIMEOUT_SECONDS = 3;
/** The events the state hook runs on. */
const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'Interrupt'];
/** The events whose hooks must be trusted for the status hooks to work. */
const TRUSTED_EVENTS = ['UserPromptSubmit', 'PermissionRequest', 'PostToolUse', 'Stop'];
const NODE_MISSING = 'node is not on PATH; Codex runs the hook with node on Windows. Put node on PATH, then run the command again.';
const CURSOR_NODE_MISSING = 'node is not on PATH; Cursor runs the hook with node on Windows. Put node on PATH, then run the command again.';
/** The events of Cursor's hooks.json that carry the state hook. */
const CURSOR_HOOK_EVENTS = ['beforeSubmitPrompt', 'preToolUse', 'postToolUse', 'postToolUseFailure', 'stop'];
const REMOVED_MESSAGE = 'Codex may ask you to review hooks that were added after these. config.toml may keep unused trust entries.';
const BAD_HOOKS_LIST = 'unexpected hooks/list response from Codex';

/** Path of the hook script that installed hooks run. installHookScript copies it there. */
function hookScriptPath(): string {
  return getGlobalOmcStatePath('provider-hooks', HOOK_SCRIPT_NAME);
}

function hooksFile(codexHome: string): string {
  return join(codexHome, 'hooks.json');
}

/** POSIX command: runs the script for a team worker, and reads and drops the event on stdin otherwise. */
function hookCommand(scriptPath: string): string {
  const script = shellQuote(scriptPath);
  return `if [ -n "$OMC_TEAM_WORKER" ] && [ -f ${script} ]; then ${shellQuote(process.execPath)} ${script} codex || :; else cat >/dev/null; fi`;
}

function entriesFor(scriptPath: string): Record<string, unknown> {
  const command = hookCommand(scriptPath);
  const commandWindows = `node "${scriptPath}" codex`;
  return Object.fromEntries(
    HOOK_EVENTS.map((event): [string, unknown] => [
      event,
      { hooks: [{ type: 'command', command, commandWindows, timeout: HOOK_TIMEOUT_SECONDS }] },
    ]),
  );
}

/**
 * POSIX command for a Cursor event: runs the script for a team worker and drops the event otherwise. Cursor reads the
 * answer from stdout, so the answer is printed here; `|| :` keeps a failing script from changing it.
 */
function cursorCommand(scriptPath: string, event: string): string {
  const script = shellQuote(scriptPath);
  const answer = event === 'beforeSubmitPrompt' ? '{"continue":true}' : '{}';
  return `if [ -n "$OMC_TEAM_WORKER" ] && [ -f ${script} ]; then ${shellQuote(process.execPath)} ${script} cursor ${event} || :; else cat >/dev/null; fi; printf '%s' ${shellQuote(answer)}`;
}

/** One Cursor hooks.json entry. Cursor has a single command field, so Windows gets its own form; the script answers there. */
function cursorEntry(scriptPath: string, event: string): Record<string, unknown> {
  const command = process.platform === 'win32' ? `node "${scriptPath}" cursor ${event}` : cursorCommand(scriptPath, event);
  return { command, timeout: HOOK_TIMEOUT_SECONDS };
}

function cursorEntriesFor(scriptPath: string): Record<string, unknown> {
  return Object.fromEntries(CURSOR_HOOK_EVENTS.map((event): [string, unknown] => [event, cursorEntry(scriptPath, event)]));
}

function cursorHooksFile(cursorHome?: string): string {
  return join(cursorHome ?? join(homedir(), '.cursor'), 'hooks.json');
}

function appServerEnv(codexHome: string): NodeJS.ProcessEnv {
  return { ...process.env, CODEX_HOME: codexHome };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseHook(value: unknown): AppServerHook {
  if (!isRecord(value)) throw new Error(BAD_HOOKS_LIST);
  const { key, eventName, command, commandWindows, currentHash, trustStatus } = value;
  if (
    typeof key !== 'string' ||
    typeof eventName !== 'string' ||
    typeof command !== 'string' ||
    (commandWindows !== undefined && commandWindows !== null && typeof commandWindows !== 'string') ||
    typeof currentHash !== 'string' ||
    typeof trustStatus !== 'string'
  ) {
    throw new Error(BAD_HOOKS_LIST);
  }
  return {
    key,
    eventName,
    command,
    commandWindows: typeof commandWindows === 'string' ? commandWindows : undefined,
    currentHash,
    trustStatus,
  };
}

/** The hooks of every entry in a `hooks/list` response. */
function parseHooksList(response: unknown): AppServerHook[] {
  if (!isRecord(response) || !Array.isArray(response.data)) throw new Error(BAD_HOOKS_LIST);
  const data: unknown[] = response.data;
  return data.flatMap((entry) => {
    if (!isRecord(entry) || !Array.isArray(entry.hooks)) throw new Error(BAD_HOOKS_LIST);
    const hooks: unknown[] = entry.hooks;
    return hooks.map(parseHook);
  });
}

async function listHooks(client: AppServerClient): Promise<AppServerHook[]> {
  return parseHooksList(await client.request('hooks/list', { cwds: [homedir()] }));
}

/**
 * Our hooks are the ones whose command, POSIX or Windows, runs the hook script. The POSIX command holds the path shell-quoted,
 * so a path with an apostrophe appears in it only in that form.
 */
function ourHooks(hooks: AppServerHook[], scriptPath: string): AppServerHook[] {
  const quotedPath = shellQuote(scriptPath);
  return hooks.filter(
    (hook) =>
      hook.command.includes(scriptPath) ||
      hook.command.includes(quotedPath) ||
      (hook.commandWindows ?? '').includes(scriptPath),
  );
}

/** Event name without case or separators, so `UserPromptSubmit` and `userPromptSubmit` compare equal. */
function eventId(name: string): string {
  return name.replace(/[^a-z]/gi, '').toLowerCase();
}

function untrustedEvents(hooks: AppServerHook[], scriptPath: string): string[] {
  const ours = ourHooks(hooks, scriptPath);
  return TRUSTED_EVENTS.filter(
    (event) => !ours.some((hook) => eventId(hook.eventName) === eventId(event) && hook.trustStatus === 'trusted'),
  );
}

function reasonOf(error: unknown): string {
  if (error instanceof TimeoutError) return 'Codex app-server did not answer in time';
  return error instanceof Error ? error.message : String(error);
}

function nodeOnPath(): boolean {
  try {
    resolveCliBinaryPath('node');
    return true;
  } catch {
    return false;
  }
}

/**
 * Asks Codex to trust our hooks. When Codex does not accept them, hooks.json gets back the bytes it had before the install,
 * unless it changed since. The message says what happened to hooks.json, and whether the trust request reached Codex,
 * because then config.toml may keep trust entries.
 */
async function trustHooks(options: CodexHooksOptions, edit: HookFileEdit, scriptPath: string): Promise<CodexHooksResult> {
  const progress = { batchSent: false };
  try {
    await withCodexAppServer(
      {
        binary: options.binary,
        env: appServerEnv(options.codexHome),
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      },
      async (client): Promise<void> => {
        const ours = ourHooks(await listHooks(client), scriptPath);
        if (ours.length === 0) throw new Error('Codex lists none of the OMC hooks');
        progress.batchSent = true;
        await client.request('config/batchWrite', {
          edits: ours.map((hook) => ({
            keyPath: 'hooks.state',
            value: { [hook.key]: { trusted_hash: hook.currentHash } },
            mergeStrategy: 'upsert',
          })),
          reloadUserConfig: true,
        });
        const missing = untrustedEvents(await listHooks(client), scriptPath);
        if (missing.length > 0) throw new Error(`still untrusted: ${missing.join(', ')}`);
      },
    );
    return { ok: true, message: `Codex trusts the OMC status hooks in ${hooksFile(options.codexHome)}.` };
  } catch (error) {
    const restored = restoreHookFile(edit);
    const reason = reasonOf(error);
    if (progress.batchSent) {
      const file = restored ? 'hooks.json was restored' : 'hooks.json was left as it is';
      return {
        ok: false,
        message: `Codex did not accept the hooks (${reason}). ${file}; config.toml may keep unused trust entries for it.`,
      };
    }
    const outcome = restored ? 'nothing was changed' : 'hooks.json was left as it is';
    return { ok: false, message: `Codex did not accept the hooks (${reason}); ${outcome}.` };
  }
}

/** Installs the OMC status hooks into the Codex home and asks Codex to trust them. */
export async function installCodexHooks(options: CodexHooksOptions): Promise<CodexHooksResult> {
  if (process.platform === 'win32' && !nodeOnPath()) return { ok: false, message: NODE_MISSING };
  try {
    const scriptPath = installHookScript();
    const edit = planHookInstall({ path: hooksFile(options.codexHome), scriptPath, entries: entriesFor(scriptPath) });
    writeHookFile(edit);
    return await trustHooks(options, edit, scriptPath);
  } catch (error) {
    return { ok: false, message: reasonOf(error) };
  }
}

/** Reports whether the OMC status hooks are installed and trusted by Codex. Changes nothing. */
export async function codexHooksStatus(options: CodexHooksOptions): Promise<CodexHooksResult> {
  const scriptPath = hookScriptPath();
  try {
    const hooks = await withCodexAppServer(
      {
        binary: options.binary,
        env: appServerEnv(options.codexHome),
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      },
      (client) => listHooks(client),
    );
    if (ourHooks(hooks, scriptPath).length === 0) return { ok: false, message: 'not installed' };
    const missing = untrustedEvents(hooks, scriptPath);
    if (missing.length > 0) return { ok: false, message: `untrusted: ${missing.join(', ')}` };
    return { ok: true, message: 'trusted' };
  } catch (error) {
    return { ok: false, message: reasonOf(error) };
  }
}

/** Removes only our hooks from the Codex home's hooks.json. The script copy stays. */
export function removeCodexHooks(options: { codexHome: string }): CodexHooksResult {
  try {
    writeHookFile(planHookRemoval({ path: hooksFile(options.codexHome), scriptPath: hookScriptPath() }));
    return { ok: true, message: REMOVED_MESSAGE };
  } catch (error) {
    return { ok: false, message: reasonOf(error) };
  }
}

/** Installs the OMC status hooks into Cursor's hooks.json. Cursor asks for no trust, so nothing else is changed. */
export function installCursorHooks(options?: { cursorHome?: string }): CodexHooksResult {
  if (process.platform === 'win32' && !nodeOnPath()) return { ok: false, message: CURSOR_NODE_MISSING };
  try {
    const scriptPath = installHookScript();
    const path = cursorHooksFile(options?.cursorHome);
    const edit = planHookInstall({ path, scriptPath, entries: cursorEntriesFor(scriptPath), topLevel: { version: 1 } });
    writeHookFile(edit);
    return { ok: true, message: `Installed the OMC status hooks in ${path}.` };
  } catch (error) {
    return { ok: false, message: reasonOf(error) };
  }
}

/** Removes only our hooks from Cursor's hooks.json. The script copy stays. */
export function removeCursorHooks(options?: { cursorHome?: string }): CodexHooksResult {
  const path = cursorHooksFile(options?.cursorHome);
  try {
    writeHookFile(planHookRemoval({ path, scriptPath: hookScriptPath() }));
    return { ok: true, message: `Removed the OMC status hooks from ${path}.` };
  } catch (error) {
    return { ok: false, message: reasonOf(error) };
  }
}
