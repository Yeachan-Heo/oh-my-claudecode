/**
 * Reads, sets and removes one key in the three user config files of the feature panel (`ConfigFile`). A write runs under
 * the file's lock and first compares the value the caller saw (`expected`): a mismatch is refused and nothing is written.
 * The file is replaced atomically and keeps its mode, owner, symlink, BOM, line endings, comments and every key this module
 * does not touch. Only user files are written here; the project file is only read (`readProjectConfigKey`), never written.
 */

import { closeSync, existsSync, fstatSync, openSync, readFileSync, constants as fsConstants } from 'fs';
import { dirname, join } from 'path';
import { isDeepStrictEqual } from 'util';
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  modify,
  parseTree,
  SyntaxKind,
  type Edit,
  type Node as JsoncNode,
} from 'jsonc-parser';
import { acquireFileLockSync, releaseFileLockSync } from '../../lib/file-lock.js';
import {
  atomicReplaceUserFileSync,
  atomicWriteFileSync,
  ensureDirSync,
  userFileWriteTarget,
  type UserFileSnapshot,
} from '../../lib/atomic-write.js';
import { callsConfigPath } from '../../voice/calls/config.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcConfigCandidates, getUserConfigPath } from '../../utils/paths.js';
import { parseJsonc } from '../../utils/jsonc.js';
import { stripLeadingUtf8Bom } from '../../../scripts/lib/utf8-bom.mjs';
import type { ChangeResult, ConfigFile } from './types.js';

/** How long a write waits for another writer's lock before it reports `failed`. */
const LOCK_TIMEOUT_MS = 2_000;
/** A config file larger than this is not read. */
const MAX_CONFIG_BYTES = 1024 * 1024;
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export type ConfigJson = string | number | boolean | null | ConfigJson[] | { [key: string]: ConfigJson };

/** The value of a key, or absent. */
export type ConfigValue = { present: true; value: ConfigJson } | { present: false };

/** The value of a key, or the problem that stopped the read. A problem never quotes file content. */
export type ConfigRead = ({ ok: true } & ConfigValue) | { ok: false; problem: string };

/** The outcome of a write, with the statuses of a change result. A message never contains a value. */
export type ConfigWriteResult = Pick<ChangeResult, 'status' | 'message'>;

/** Reads one key (a dotted path such as `codeSimplifier.enabled`). A missing file has no keys. */
export function readConfigKey(file: ConfigFile, keyPath: string): ConfigRead {
  try {
    const keys = splitKeyPath(keyPath);
    const target = userFileWriteTarget(configFilePath(file));
    const loaded = readTarget(target);
    if (loaded === null) return { ok: true, present: false };
    const doc = parseDocument(target, loaded.raw);
    return { ok: true, ...valueAt(doc.root, keys) };
  } catch (error) {
    return { ok: false, problem: reason(error) };
  }
}

/** Reads one key of the project file `.claude/omc.jsonc` under `projectDir`, the file the loader merges over the user config. A missing file has no keys. */
export function readProjectConfigKey(projectDir: string, keyPath: string): ConfigRead {
  try {
    const keys = splitKeyPath(keyPath);
    const target = join(projectDir, '.claude', 'omc.jsonc');
    const loaded = readTarget(target);
    if (loaded === null) return { ok: true, present: false };
    const doc = parseDocument(target, loaded.raw);
    return { ok: true, ...valueAt(doc.root, keys) };
  } catch (error) {
    return { ok: false, problem: reason(error) };
  }
}

/** Sets one key to `value`, if the file still holds `expected` for it. A missing file or directory is created. */
export function setConfigKey(
  file: ConfigFile,
  keyPath: string,
  value: ConfigJson,
  expected: ConfigValue,
): ConfigWriteResult {
  return update(file, keyPath, expected, { present: true, value });
}

/** Removes one key, if the file still holds `expected` for it. A removed key leaves its parent object in place. */
export function removeConfigKey(file: ConfigFile, keyPath: string, expected: ConfigValue): ConfigWriteResult {
  return update(file, keyPath, expected, { present: false });
}

/** True when the user file a ConfigFile names exists. A path that cannot be resolved counts as existing, so no caller creates it. */
export function configFileExists(file: ConfigFile): boolean {
  try {
    return existsSync(userFileWriteTarget(configFilePath(file)));
  } catch {
    return true;
  }
}

/** The user file a ConfigFile names. `global` is the first existing candidate, or the first candidate when none exists. */
function configFilePath(file: ConfigFile): string {
  if (file === 'omc-config') return join(getClaudeConfigDir(), '.omc-config.json');
  if (file === 'omc-jsonc') return getUserConfigPath();
  if (file === 'voice-calls') return callsConfigPath();
  const candidates = getGlobalOmcConfigCandidates('config.json');
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

function splitKeyPath(keyPath: string): string[] {
  const keys = keyPath.split('.');
  if (keys.some((key) => key === '')) throw new Error(`invalid config key: ${keyPath}`);
  return keys;
}

function update(file: ConfigFile, keyPath: string, expected: ConfigValue, next: ConfigValue): ConfigWriteResult {
  const label = `${keyPath} in ${file}`;
  try {
    const keys = splitKeyPath(keyPath);
    const target = userFileWriteTarget(configFilePath(file));
    const dir = dirname(target);
    if (next.present) {
      ensureDirSync(dir);
    } else if (!existsSync(dir)) {
      // Nothing can be stored under a missing directory, so there is nothing to remove.
      return expected.present
        ? { status: 'refused', message: `${label}: the file does not hold the expected value; nothing was written` }
        : { status: 'unchanged', message: `${label}: already absent` };
    }

    const lock = acquireFileLockSync(`${target}.lock`, { timeoutMs: LOCK_TIMEOUT_MS });
    if (lock === null) {
      return { status: 'failed', message: `${label}: another write holds the lock; nothing was written` };
    }
    try {
      return writeLocked(target, keys, label, expected, next);
    } finally {
      releaseFileLockSync(lock);
    }
  } catch (error) {
    return { status: 'failed', message: `${label}: not written: ${reason(error)}` };
  }
}

/** The compare-and-write step. The caller holds the lock on `target`. */
function writeLocked(
  target: string,
  keys: string[],
  label: string,
  expected: ConfigValue,
  next: ConfigValue,
): ConfigWriteResult {
  const loaded = readTarget(target);
  const doc = parseDocument(target, loaded?.raw ?? '');
  const current = valueAt(doc.root, keys);
  if (!isDeepStrictEqual(current, expected)) {
    return { status: 'refused', message: `${label}: the file does not hold the expected value; nothing was written` };
  }
  if (isDeepStrictEqual(current, next)) {
    return { status: 'unchanged', message: `${label}: already set` };
  }
  // Writing through a scalar parent would replace a value that is not this key's, so it is refused.
  if (parentIsScalar(doc.root, keys)) {
    return { status: 'failed', message: `${label}: a parent key is not an object; nothing was written` };
  }
  // JSON.parse keeps the last of two equal keys, while `modify` and the removal use the first, so a repeated key is refused.
  const repeated = repeatedKeyOnPath(doc.source, keys);
  if (repeated !== undefined) {
    return { status: 'failed', message: `${label}: "${repeated}" appears more than once; keep one and try again. Nothing was written` };
  }

  const edits = next.present
    ? modify(doc.source, keys, next.value, { formattingOptions: { insertSpaces: true, tabSize: 2, eol: doc.eol } })
    : removalEdits(doc.source, keys);
  const updated = applyEdits(doc.source, edits);
  const content = doc.bom ? `\uFEFF${updated}` : updated;
  if (loaded === null) {
    atomicWriteFileSync(target, content);
  } else {
    atomicReplaceUserFileSync(target, content, loaded.snapshot);
  }
  return { status: 'changed', message: `${label}: written` };
}

/**
 * The edits that remove one key: its property and one comma beside it. `modify` would also cut the comments between the keys
 * (the one after the previous key, say), so the removal is computed here. A line that the removal leaves blank goes too.
 */
function removalEdits(source: string, keys: string[]): Edit[] {
  const root = parseTree(source);
  const property = root === undefined ? undefined : findNodeAtLocation(root, keys)?.parent;
  const siblings = property?.parent?.children;
  if (property === undefined || siblings === undefined) throw new Error('internal: the key to remove is not in the file');

  const index = siblings.indexOf(property);
  const start = property.offset;
  const end = start + property.length;
  let comma: number | undefined;
  if (index < siblings.length - 1) comma = commaOffset(source, end);
  else {
    // A last property may carry a trailing comma, which is beside it too.
    comma = optionalCommaOffset(source, end);
    if (comma === undefined && index > 0) comma = commaOffset(source, siblings[index - 1].offset + siblings[index - 1].length);
  }

  // A comma on the same line as the key goes with it; a comma on another line gets its own edit.
  let from = start;
  let to = end;
  let sameSpan = false;
  if (comma !== undefined && comma >= end && isBlank(source, end, comma)) {
    to = comma + 1;
    sameSpan = true;
  } else if (comma !== undefined && comma < start && isBlank(source, comma + 1, start)) {
    from = comma;
    sameSpan = true;
  }

  const lineStart = source.lastIndexOf('\n', from - 1) + 1;
  const newline = source.indexOf('\n', to);
  const lineEnd = newline === -1 ? source.length : newline;
  if (isBlank(source, lineStart, from) && isBlank(source, to, lineEnd)) {
    from = lineStart;
    to = Math.min(lineEnd + 1, source.length);
  }

  const edits: Edit[] = [{ offset: from, length: to - from, content: '' }];
  if (comma !== undefined && !sameSpan) edits.push({ offset: comma, length: 1, content: '' });
  return edits;
}

/** The offset of the first comma after `from`. Comments are scanned as tokens, so a comma inside one is not taken. */
function commaOffset(source: string, from: number): number {
  const offset = optionalCommaOffset(source, from);
  if (offset === undefined) throw new Error('internal: no comma beside the key');
  return offset;
}

/** The offset of a comma after `from` before the closing brace, or undefined when there is none. */
function optionalCommaOffset(source: string, from: number): number | undefined {
  const scanner = createScanner(source, false);
  scanner.setPosition(from);
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    if (token === SyntaxKind.CommaToken) return scanner.getTokenOffset();
    if (token === SyntaxKind.CloseBraceToken) return undefined;
  }
  return undefined;
}

/** True when the text between two offsets is only spaces, tabs and a carriage return. */
function isBlank(source: string, from: number, to: number): boolean {
  return /^[ \t\r]*$/.test(source.slice(from, to));
}

interface LoadedFile {
  raw: string;
  snapshot: UserFileSnapshot;
}

/** The file as it is now, read through a descriptor so the snapshot names the bytes that were read. Null when it does not exist. */
function readTarget(target: string): LoadedFile | null {
  let fd: number;
  try {
    fd = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile()) throw new Error(`${target} is not a regular file`);
    if (stats.size > BigInt(MAX_CONFIG_BYTES)) throw new Error(`${target} is too large`);
    const raw = decodeUtf8(readFileSync(fd), target);
    return { raw, snapshot: { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs } };
  } finally {
    closeSync(fd);
  }
}

function decodeUtf8(bytes: Buffer, target: string): string {
  try {
    return UTF8_STRICT.decode(bytes);
  } catch {
    throw new Error(`${target} is not valid UTF-8`);
  }
}

interface Document {
  /** The file text without its BOM; the edit runs on this text. */
  source: string;
  bom: boolean;
  eol: string;
  root: Record<string, unknown>;
}

/** The JSONC object of a file. A blank file is an empty object. */
function parseDocument(target: string, raw: string): Document {
  const bom = raw.startsWith('\uFEFF');
  const text = stripLeadingUtf8Bom(raw);
  const source = text.trim() === '' ? '{}\n' : text;
  let root: unknown;
  try {
    root = parseJsonc(source);
  } catch {
    // The parser message can quote the content, so it is replaced by a fixed one.
    throw new Error(`${target} is not valid JSON or JSONC`);
  }
  if (!isObject(root)) throw new Error(`${target} must hold a JSON object`);
  return { source, bom, eol: source.includes('\r\n') ? '\r\n' : '\n', root };
}

function valueAt(root: Record<string, unknown>, keys: string[]): ConfigValue {
  let node: unknown = root;
  for (const key of keys) {
    if (!isObject(node) || !Object.hasOwn(node, key)) return { present: false };
    node = node[key];
  }
  return { present: true, value: node as ConfigJson };
}

/** True when a key on the way to `keys` holds a value that is not an object. */
function parentIsScalar(root: Record<string, unknown>, keys: string[]): boolean {
  let node = root;
  for (const key of keys.slice(0, -1)) {
    if (!Object.hasOwn(node, key)) return false;
    const child = node[key];
    if (!isObject(child)) return true;
    node = child;
  }
  return false;
}

/** The first key on `keys` that its object repeats, or undefined. Each step follows the first occurrence of the key. */
function repeatedKeyOnPath(source: string, keys: string[]): string | undefined {
  let node: JsoncNode | undefined = parseTree(source);
  for (const key of keys) {
    if (node?.type !== 'object' || node.children === undefined) return undefined;
    const matches = node.children.filter((property) => property.children?.[0]?.value === key);
    if (matches.length > 1) return key;
    node = matches[0]?.children?.[1];
  }
  return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
