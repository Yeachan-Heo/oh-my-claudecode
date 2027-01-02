import { chmodSync, existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync, userFileWriteTarget } from '../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { resolveRuntimeCliPath } from './runtime-owner-client.js';
import { shellQuote } from './tmux-session.js';

/**
 * A planned change to one provider hooks file. `before` is the bytes read (null when the file is absent),
 * `after` is the text to write, and `changed` is false when writing would leave the bytes as they are.
 */
export interface HookFileEdit {
  path: string;
  before: Buffer | null;
  after: string;
  changed: boolean;
}

const HOOK_SCRIPT_NAME = 'provider-state-hook.mjs';
const BACKUP_SUFFIX = '.omc-backup';
const CHANGED_DURING_INSTALL = 'hooks.json changed while installing; run the command again.';

/**
 * Plan adding one entry per event to a hooks file. An entry is ours when its command, or a command in its `hooks` list,
 * contains `scriptPath`. An existing entry of ours is replaced in place, and any extra ones are dropped; otherwise the
 * entry is appended. Codex wraps each entry in a `hooks` list; Cursor entries are flat.
 * `topLevel` fields are set only when the file does not have them. Every other field and hook is kept as it is.
 * Throws, without planning a write, when the file is not a JSON object or its hooks are not in the expected shape.
 */
export function planHookInstall(input: {
  path: string;
  scriptPath: string;
  entries: Readonly<Record<string, unknown>>;
  topLevel?: Readonly<Record<string, unknown>>;
}): HookFileEdit {
  const before = readHookFile(input.path);
  const doc = parseHookFile(input.path, before);
  const hooks = hooksOf(doc, input.path);
  doc.hooks = hooks;
  for (const [event, group] of Object.entries(input.entries)) {
    const current = hooks[event];
    const groups: unknown[] = Array.isArray(current) ? current : [];
    hooks[event] = withGroup(groups, group, input.scriptPath);
  }
  for (const [key, value] of Object.entries(input.topLevel ?? {})) {
    if (!(key in doc)) doc[key] = value;
  }
  return editFor(input.path, before, doc);
}

/**
 * Plan removing our hook entries from a hooks file. Only our hooks go: a group keeps its other hooks and fields, and
 * is deleted when no hook is left in it. Event lists left empty by the removal are deleted too. A file with no entry
 * of ours is planned unchanged. Throws, without planning a write, when the file cannot be read as expected.
 */
export function planHookRemoval(input: { path: string; scriptPath: string }): HookFileEdit {
  const before = readHookFile(input.path);
  if (before === null) return { path: input.path, before, after: '', changed: false };
  const doc = parseHookFile(input.path, before);
  const hooks = hooksOf(doc, input.path);
  let removed = false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.flatMap((group: unknown) => withoutOurs(group, input.scriptPath));
    if (kept.length === groups.length && kept.every((group, index) => group === groups[index])) continue;
    removed = true;
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (!removed) return { path: input.path, before, after: before.toString('utf8'), changed: false };
  return editFor(input.path, before, doc);
}

/**
 * Write a planned edit. Refuses when the file no longer has the bytes the plan read. The first change keeps a copy
 * of the original bytes in `<path>.omc-backup`; later changes do not replace that copy. A symlink keeps its link.
 */
export function writeHookFile(edit: HookFileEdit): void {
  if (!edit.changed) return;
  if (!sameBytes(readHookFile(edit.path), edit.before)) throw new Error(CHANGED_DURING_INSTALL);
  if (edit.before !== null) {
    const backup = `${edit.path}${BACKUP_SUFFIX}`;
    if (!existsSync(backup)) atomicWriteFileSync(backup, edit.before);
  }
  writeUserFile(edit.path, edit.after);
}

/**
 * Put back the bytes a planned edit read, or remove the file when it was absent. Does nothing for an unchanged plan and
 * when the file no longer holds the bytes the plan wrote, so a later change by someone else is kept. Returns true only
 * when it put the bytes back.
 */
export function restoreHookFile(edit: HookFileEdit): boolean {
  if (!edit.changed) return false;
  if (!sameBytes(readHookFile(edit.path), Buffer.from(edit.after, 'utf8'))) return false;
  if (edit.before === null) {
    try {
      unlinkSync(userFileWriteTarget(edit.path));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    return true;
  }
  writeUserFile(edit.path, edit.before);
  return true;
}

/** Copy the hook script next to the other OMC state, readable by its owner only. Returns the copy's path. */
export function installHookScript(): string {
  const source = join(dirname(resolveRuntimeCliPath()), '..', 'scripts', HOOK_SCRIPT_NAME);
  const target = getGlobalOmcStatePath('provider-hooks', HOOK_SCRIPT_NAME);
  atomicWriteFileSync(target, readFileSync(source));
  return target;
}

/**
 * Refresh the installed hook script when a copy exists, so a start runs the script of this release. Never creates the copy
 * and never changes a hooks file. A failure is a warning on stderr, and the start goes on.
 */
export function refreshInstalledHookScript(): void {
  if (!existsSync(getGlobalOmcStatePath('provider-hooks', HOOK_SCRIPT_NAME))) return;
  try {
    installHookScript();
  } catch (error) {
    console.error(`warning: the provider hook script was not refreshed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function readHookFile(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

function parseHookFile(path: string, before: Buffer | null): Record<string, unknown> {
  if (before === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(before.toString('utf8'));
  } catch {
    throw new Error(`${path} is not valid JSON; fix it by hand, then run the command again.`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${path} must hold a JSON object; fix it by hand, then run the command again.`);
  return parsed;
}

/** The `hooks` object of a file, with every event list checked. A missing `hooks` field counts as an empty object. */
function hooksOf(doc: Record<string, unknown>, path: string): Record<string, unknown> {
  const hooks = 'hooks' in doc ? doc.hooks : {};
  if (!isPlainObject(hooks)) throw new Error(`${path}: "hooks" must be an object; fix it by hand, then run the command again.`);
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) throw new Error(`${path}: "hooks.${event}" must be an array; fix it by hand, then run the command again.`);
  }
  return hooks;
}

/** An entry is ours when its own command, or a command in its `hooks` list, contains `scriptPath`. */
function isOwnGroup(group: unknown, scriptPath: string): boolean {
  if (!isPlainObject(group)) return false;
  if (isOwnCommand(group.command, scriptPath)) return true;
  return Array.isArray(group.hooks)
    && group.hooks.some((hook: unknown) => isPlainObject(hook) && isOwnCommand(hook.command, scriptPath));
}

/** A command is ours when it names the script by its path, or by the shell-quoted path that a POSIX command holds. */
function isOwnCommand(command: unknown, scriptPath: string): boolean {
  return typeof command === 'string' && (command.includes(scriptPath) || command.includes(shellQuote(scriptPath)));
}

/**
 * What is left of a group once our hooks are removed. A group with a `hooks` list loses only our hooks and is dropped
 * when none remain. A flat entry is ours when its own command is. Returns the group itself when it holds nothing of ours.
 */
function withoutOurs(group: unknown, scriptPath: string): unknown[] {
  if (!isPlainObject(group)) return [group];
  const { hooks: list } = group;
  if (!Array.isArray(list)) return isOwnCommand(group.command, scriptPath) ? [] : [group];
  const hooks = list.filter((hook: unknown) => !(isPlainObject(hook) && isOwnCommand(hook.command, scriptPath)));
  if (hooks.length === list.length) return [group];
  return hooks.length === 0 ? [] : [{ ...group, hooks }];
}

/**
 * Our group replaces the first of ours in place. Each other group of ours keeps only the hooks that are not ours, as a
 * group of its own after it, so a user hook added to one of our groups survives a reinstall.
 */
function withGroup(groups: unknown[], group: unknown, scriptPath: string): unknown[] {
  const first = groups.findIndex((item) => isOwnGroup(item, scriptPath));
  if (first === -1) return [...groups, group];
  return groups.flatMap((item, index) => {
    if (!isOwnGroup(item, scriptPath)) return [item];
    const rest = withoutOurs(item, scriptPath);
    return index === first ? [group, ...rest] : rest;
  });
}

function editFor(path: string, before: Buffer | null, doc: Record<string, unknown>): HookFileEdit {
  const after = `${JSON.stringify(doc, null, 2)}\n`;
  return { path, before, after, changed: before === null || !before.equals(Buffer.from(after, 'utf8')) };
}

function sameBytes(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null || b === null) return a === b;
  return a.equals(b);
}

/** Write through a symlink to its target and keep the file's mode when it already exists. */
function writeUserFile(path: string, content: string | Buffer): void {
  const target = userFileWriteTarget(path);
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : null;
  atomicWriteFileSync(target, content);
  if (mode !== null) chmodSync(target, mode);
}
