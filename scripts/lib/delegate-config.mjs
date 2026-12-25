/**
 * `.omc/delegate.jsonc`: the permission level of a delegate agent, its tool name patterns per class, and its hard blocks.
 * The PreToolUse guard (delegate-guard.mjs) and the command line (src/delegate) read it through this module, so both
 * classify a call the same way. Plain JavaScript, so the hook loads it without a build.
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stripJsoncComments } from './agent-model-config.mjs';
import { readRegularFile } from './regular-file.mjs';

export const DELEGATE_CONFIG_RELATIVE_PATH = join('.omc', 'delegate.jsonc');
export const DELEGATE_TOOL_CLASSES = ['read', 'draft', 'send', 'admin'];

const LEVELS = [1, 2, 3];
const KEYS = ['level', 'tools', 'hardBlocks', 'audit'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPatternList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim() !== '');
}

/**
 * Parses the text of the file. A valid file gives the config (every tool class present, hardBlocks [] when absent) and no
 * findings; an invalid one gives no config and one finding per problem.
 */
export function parseDelegateConfig(text) {
  let value;
  try {
    value = JSON.parse(stripJsoncComments(text));
  } catch {
    return { config: null, findings: ['the file is not valid JSONC'] };
  }
  if (!isObject(value)) return { config: null, findings: ['the file must be a JSON object'] };

  const findings = [];
  for (const key of Object.keys(value)) {
    if (!KEYS.includes(key)) findings.push(`unknown key "${key}"`);
  }
  if (!LEVELS.includes(value.level)) findings.push('level must be 1, 2 or 3');

  const tools = { read: [], draft: [], send: [], admin: [] };
  if (value.tools !== undefined) {
    if (!isObject(value.tools)) {
      findings.push('tools must be an object');
    } else {
      for (const [klass, patterns] of Object.entries(value.tools)) {
        if (!DELEGATE_TOOL_CLASSES.includes(klass)) findings.push(`unknown tool class "${klass}"`);
        else if (!isPatternList(patterns)) findings.push(`tools.${klass} must be a list of tool name patterns`);
        else tools[klass] = [...patterns];
      }
    }
  }

  let hardBlocks = [];
  if (value.hardBlocks !== undefined) {
    if (!isPatternList(value.hardBlocks)) findings.push('hardBlocks must be a list of tool name patterns');
    else hardBlocks = [...value.hardBlocks];
  }
  if (value.audit !== undefined && typeof value.audit !== 'boolean') findings.push('audit must be true or false');

  if (findings.length > 0) return { config: null, findings };
  const config = { level: value.level, tools, hardBlocks };
  if (value.audit !== undefined) config.audit = value.audit;
  return { config, findings: [] };
}

/** A tool name pattern: `*` matches any run of characters, everything else is literal (mcp__gmail__send* matches send_message). */
export function patternMatches(pattern, name) {
  const source = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(name);
}

/** The class of a tool name: hardBlock first, then send, admin, draft and read. null when no class names it. */
export function classifyDelegateTool(config, toolName) {
  if (typeof toolName !== 'string' || toolName === '') return null;
  if (config.hardBlocks.some((pattern) => patternMatches(pattern, toolName))) return 'hardBlock';
  for (const klass of ['send', 'admin', 'draft', 'read']) {
    if (config.tools[klass].some((pattern) => patternMatches(pattern, toolName))) return klass;
  }
  return null;
}

// A directory that holds one of these is the root of a working tree: the delegate file is not searched above it.
const WORKING_TREE_MARKERS = ['.git', '.omc-workspace'];

function workingTreeRootOf(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (WORKING_TREE_MARKERS.some((marker) => existsSync(join(dir, marker)))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The delegate file that governs `cwd`: the nearest `.omc/delegate.jsonc` from `cwd` up to the root of its working tree (the
 * nearest directory with `.git` or `.omc-workspace`). Outside a working tree only `cwd` is searched. Null when there is none.
 */
export function findDelegateConfigPath(cwd) {
  const start = resolve(cwd);
  const top = workingTreeRootOf(start) ?? start;
  for (let dir = start; ; dir = dirname(dir)) {
    const candidate = join(dir, DELEGATE_CONFIG_RELATIVE_PATH);
    if (existsSync(candidate)) return candidate;
    if (dir === top || dirname(dir) === dir) return null;
  }
}

/**
 * Reads the delegate file that governs `cwd` (see findDelegateConfigPath). A missing file gives exists false. A file that exists but cannot be read as a
 * regular file throws; the caller decides what that means.
 */
export function readDelegateConfig(cwd) {
  const path = findDelegateConfigPath(cwd);
  if (path === null) return { exists: false, config: null, findings: [] };
  let text;
  try {
    text = readRegularFile(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, config: null, findings: [] };
    throw error;
  }
  return { exists: true, ...parseDelegateConfig(text) };
}
