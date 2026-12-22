// PreToolUse guard of the effect acceptance rules: a call that a rule of .omc/effect-accept.json covers is denied, so the
// effect is performed by effect_commit through the provider (or by the owner), never by the model's own tool call. The
// rules file itself is owner-managed: a model call that writes it or the file it links to is denied, and so is a call
// that would remove or forge the journal records it relies on.

import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { EFFECT_ACCEPT_RULES_FILE, findProtectedRule, isEffectRulesWrite, isGuardedToolName, loadEffectAcceptRules } from './effect-accept.mjs';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
/** A tool name that can rewrite a path, including ast_grep_replace and an MCP write tool. */
const MUTATING_TOOL = /(write|edit|replace|patch|delete|remove|move|rename|apply|append|create)/i;
/** A shell command that can replace, remove or redirect content. Used only together with a protected path. */
const WRITE_OR_REMOVE =
  /(\b(?:rm|rmdir|unlink|mv|move|ren|rename|del|erase|rd|truncate|set-content|out-file|new-item|clean|remove-item|tee|cp|touch|sed|perl|python|node|open|write)\b|>>?)/i;

/** The real path when it exists, following links; undefined for a missing path or a broken link. */
function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isWithin(parent, path) {
  const rel = relative(parent, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether `target` is an existing directory that contains `path`; a recursive tool would reach the protected file there. */
function isDirectoryAncestor(target, path) {
  const real = canonicalPath(target);
  if (real === undefined) return false;
  try {
    if (!statSync(real).isDirectory()) return false;
  } catch {
    return false;
  }
  return isWithin(real, path);
}

function resolvedTarget(path, baseDir) {
  return isAbsolute(path) ? path : resolve(baseDir, path);
}

/** The path tokens of a shell command, with a trailing slash or glob removed. */
function shellTokens(command) {
  return command
    .split(/[\s'"`;&|()<>]+/)
    .filter(Boolean)
    .map((token) => token.replace(/\/\*+$/, '').replace(/\/+$/, ''));
}

/** The separators between the commands of one shell line: `cd x && rm -rf .omc`, `cd x; rm -rf .omc`, a pipe or a new line. */
const COMMAND_SPLIT = /&&|\|\||[;&|\n]/;
const CD_VERBS = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl']);
const REMOVAL_COMMAND = /\b(?:rm|rmdir|unlink|mv|move|ren|rename|del|erase|rd|remove-item|ri|rmtree|rmSync|rmdirSync|unlinkSync|renameSync)\b/i;
/** A word of a command line: a double-quoted, single-quoted or bare word, with the quotes left out. */
const WORD = /"([^"]*)"|'([^']*)'|([^\s"']+)/g;
/** The variables the guard reads: $HOME, $PWD and their braced forms. Any other `$` is an expansion it cannot read. */
const READABLE_VARIABLE = /\$\{(HOME|PWD)\}|\$(HOME|PWD)(?!\w)/g;

/**
 * The value of a word with $HOME, $PWD and a leading ~ replaced, where `dir` is the directory the word is read in; undefined when the
 * word holds another expansion (a variable, a command substitution, `~user`) whose value the guard cannot read.
 */
function readWord(word, dir) {
  const home = homedir();
  const expanded = word
    .replace(READABLE_VARIABLE, (_, braced, bare) => ((braced ?? bare) === 'HOME' ? home : dir))
    .replace(/^~(?=[/\\]|$)/, () => home);
  return /[$`]|^~/.test(expanded) ? undefined : expanded;
}

/** Whether a piece of a command line holds an expansion the guard cannot read. */
function hasUnreadable(text) {
  return /[$`]/.test(text.replace(READABLE_VARIABLE, '')) || /(?:^|[\s"'=])~[^\s/\\"']/.test(text);
}

/** The words of one command of a shell line, without quotes; a leading `(` or `{` and a trailing `)` or `}` are dropped. */
function segmentWords(segment) {
  return [...segment.matchAll(WORD)].map((match) => (match[1] ?? match[2] ?? match[3]).replace(/^[({]+|[)}]+$/g, '')).filter(Boolean);
}

/**
 * The directories a shell line runs in, in order: the base directory, then the directory of each cd, pushd, Set-Location and git -C
 * target, resolved against the directory that is current at that point. `unknown` is set when such a target, or a removal, names a value
 * the guard cannot read: it cannot tell which directory the line reaches.
 * @returns {{ dirs: string[], unknown: boolean }}
 */
function shellScope(command, baseDir) {
  const start = resolve(baseDir);
  const dirs = [start];
  let cwd = start;
  let unknown = false;
  for (const segment of command.split(COMMAND_SPLIT)) {
    const words = segmentWords(segment);
    const verb = (words[0] ?? '').toLowerCase();
    const dashC = words.indexOf('-C');
    if (CD_VERBS.has(verb)) {
      const arg = words.slice(1).find((word) => word === '-' || !word.startsWith('-')) ?? '~';
      const next = arg === '-' ? undefined : readWord(arg, cwd);
      if (next === undefined) {
        unknown = true;
      } else {
        cwd = resolve(cwd, next);
        dirs.push(cwd);
      }
    } else if (verb === 'git' && dashC > 0 && dashC + 1 < words.length) {
      const next = readWord(words[dashC + 1], cwd);
      if (next === undefined) unknown = true;
      else dirs.push(resolve(cwd, next));
    }
    if (REMOVAL_COMMAND.test(segment) && hasUnreadable(segment)) unknown = true;
  }
  return { dirs, unknown };
}

/** The absolute paths a shell line names: each token resolved against every directory the line runs in, with $HOME, $PWD and ~ read. */
function shellCandidates(command, dirs) {
  const paths = [];
  for (const token of shellTokens(command)) {
    for (const dir of dirs) {
      const word = readWord(token, dir);
      if (word !== undefined) paths.push(resolve(dir, word));
    }
  }
  return paths;
}

/** `git clean` with force and directories or ignored files, aimed at the whole working tree rather than a named path. */
function isDirectoryWideCleanup(command) {
  const tokens = shellTokens(command);
  if (tokens[0] !== 'git' || tokens[1] !== 'clean') return false;
  let force = false;
  let directories = false;
  let ignored = false;
  let namedPath = false;
  for (const token of tokens.slice(2)) {
    if (token.startsWith('-')) {
      if (token.includes('f') || token === '--force') force = true;
      if (token.includes('d')) directories = true;
      if (token.includes('x')) ignored = true;
    } else if (token !== '.' && token !== './') {
      namedPath = true;
    }
  }
  return force && (directories || ignored) && !namedPath;
}

/**
 * Whether a destructive command names a record or permission below the journal directory, among the absolute `paths` it names. While
 * effect state exists (`enabled`), it also names the journal directory, one of its ancestors or the state directory that holds it:
 * removing those removes the journal. A journal of a root that is not the hook's own (`always` false) is refused only while it has state.
 */
function mentionsJournal(paths, effectsDir, enabled, always) {
  const effects = resolve(effectsDir);
  const stateDir = dirname(effects);
  const roots = new Set([resolve(dirname(stateDir)), stateDir, effects]);
  return paths.some((target) => (enabled && roots.has(target)) || (isWithin(effects, target) && (always || enabled)));
}

/** Whether a call can rewrite a path; a dry-run preview cannot. */
function isMutating(toolName, input) {
  if (WRITE_TOOLS.has(toolName)) return true;
  if (input.dryRun === true || !MUTATING_TOOL.test(toolName)) return false;
  if (toolName.startsWith('mcp__')) {
    // An MCP name such as mcp__calendar__create is not a file write unless it names a path or asks for a dry run.
    return ['file_path', 'notebook_path', 'path', 'target', 'file'].some((field) => typeof input[field] === 'string') || typeof input.dryRun === 'boolean';
  }
  return true;
}

/** Whether the tool can rewrite JSON: ast_grep_replace is limited to its language; other file tools are not. */
function affectsJson(toolName, input) {
  return toolName !== 'ast_grep_replace' || input.language === 'json';
}

/** The paths a mutating call can rewrite, or [] for a read-only tool. No path means the tool's working-directory default. */
function mutationTargets(toolName, input, baseDir) {
  if (!isMutating(toolName, input)) return [];
  const fields = ['file_path', 'notebook_path', 'path', 'target', 'file'].filter((field) => typeof input[field] === 'string');
  if (fields.length > 0) return fields.map((field) => input[field]);
  // Only a recursive file tool (ast_grep_replace, or one that declares dryRun) defaults to the working directory.
  // TaskCreate or TodoWrite also match a mutating verb but never touch project files.
  if (toolName === 'ast_grep_replace' || typeof input.dryRun === 'boolean') return [baseDir];
  return [];
}

/** Whether an `.omc` root holds effect state: a rules file, or a journal directory. */
function hasEffectState(omcRoot) {
  return existsSync(join(omcRoot, EFFECT_ACCEPT_RULES_FILE)) || existsSync(join(omcRoot, 'state', 'effects'));
}

/**
 * The `.omc` roots a call reaches: the state root of the hook and each `.omc` directory that a named path reaches. A named path reaches
 * an `.omc` only as the directory itself, as its state (or below it) or as its rules file. Any other path below `.omc`, such as a team
 * worker's worktree, does not: a call in such a worktree does not touch the state of the project that contains it.
 * @param {string} omcRoot
 * @param {string[]} paths the absolute paths the call names
 * @returns {string[]}
 */
function stateRootsOf(omcRoot, paths) {
  const roots = new Set([resolve(omcRoot)]);
  for (const path of paths) {
    for (let dir = path; ; dir = dirname(dir)) {
      if (basename(dir) === '.omc' && reachesState(dir, path)) roots.add(dir);
      if (dirname(dir) === dir) break;
    }
  }
  return [...roots];
}

/** Whether a path names the `.omc` at `omc` itself, its state, or its rules file. */
function reachesState(omc, path) {
  const rel = relative(omc, path).toLowerCase();
  return rel === '' || rel === EFFECT_ACCEPT_RULES_FILE || rel === 'state' || rel.startsWith(`state${sep}`);
}

/**
 * The denial for a write to the effect journal, where a forged terminal record would be replayed without the provider.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} effectsDir
 * @param {string} baseDir
 * @param {boolean} enabled whether effect state exists in the root; the directory and its ancestors are refused only then
 * @param {boolean} always whether the root is the hook's own: its journal is refused whether or not effect state exists
 * @param {string[] | undefined} shellPaths the absolute paths a shell command names; undefined for a file tool
 * @returns {string | undefined}
 */
function journalWriteReason(toolName, toolInput, effectsDir, baseDir, enabled, always, shellPaths) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const targets = mutationTargets(toolName, input, baseDir);
  if (targets.length > 0) {
    const effectsReal = canonicalPath(effectsDir) ?? effectsDir;
    for (const value of targets) {
      const target = canonicalPath(resolvedTarget(value, baseDir)) ?? resolvedTarget(value, baseDir);
      const atRoot = enabled && target === effectsReal && affectsJson(toolName, input);
      const ancestor = enabled && isDirectoryAncestor(target, effectsReal) && affectsJson(toolName, input);
      if ((isWithin(effectsReal, target) && (always || enabled)) || atRoot || ancestor) {
        return `[EFFECT GUARD] ${toolName} writes an effect journal record under ${effectsDir}. The journal is written only by effect_commit; a model-written receipt would be replayed without the provider.`;
      }
    }
    return undefined;
  }
  if (shellPaths !== undefined) {
    if (mentionsJournal(shellPaths, effectsDir, enabled, always) && WRITE_OR_REMOVE.test(input.command)) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove an effect journal record under ${effectsDir}. Only effect_commit writes the journal.`;
    }
  }
  return undefined;
}

/**
 * The denial for a write to the real target of a symlinked rules file. The basename check covers the link; this covers
 * the file it points at, which would otherwise let a model empty the policy through the target's own name.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} rulesPath
 * @param {string} baseDir
 * @returns {string | undefined}
 */
function policyTargetReason(toolName, toolInput, rulesPath, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const rulesReal = canonicalPath(rulesPath) ?? resolve(rulesPath);
  const targetName = basename(rulesReal).toLowerCase();
  const targets = mutationTargets(toolName, input, baseDir);
  if (targets.length > 0) {
    for (const value of targets) {
      const target = canonicalPath(resolvedTarget(value, baseDir)) ?? resolvedTarget(value, baseDir);
      if (target === rulesReal || (isDirectoryAncestor(target, rulesReal) && affectsJson(toolName, input))) {
        return `[EFFECT GUARD] ${toolName} writes the target of ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed: only the owner edits it.`;
      }
    }
    return undefined;
  }
  if (SHELL_TOOLS.has(toolName) && typeof input.command === 'string' && targetName !== EFFECT_ACCEPT_RULES_FILE) {
    if (input.command.toLowerCase().includes(targetName) && WRITE_OR_REMOVE.test(input.command)) {
      return `[EFFECT GUARD] this ${toolName} call can replace or remove the target of ${EFFECT_ACCEPT_RULES_FILE}. The effect rules file is owner-managed.`;
    }
  }
  return undefined;
}

/**
 * The denial for a call the rules file covers, or undefined when the call may run. A guarded call while the rules file
 * cannot be read is denied: a policy that cannot be read must not be mistaken for a policy that does not exist.
 * The guard is on while effect state exists: the rules file or the journal of the state root, or of a `.omc` directory that the
 * call names. A shell call names the paths of its tokens resolved against baseDir and against each cd, pushd, Set-Location and git -C
 * target of the same command. While the guard is on it also refuses a removal of the `.omc` directory or of its state, a whole-tree
 * cleanup, and a removal or directory change through a value the guard cannot read. Without state it refuses none of these, so a
 * removal of an unrelated .omc or its state passes. A name of the rules file and a write to the journal of the state root are refused
 * in every case: a first record or rules file must not be forged.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {string} omcRoot the .omc root, where the rules file and state live
 * @param {string} baseDir the project directory that relative write paths resolve against
 * @returns {{ reason: string } | undefined}
 */
export function evaluateEffectGuard(toolName, toolInput, omcRoot, baseDir) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  const rulesPath = join(omcRoot, EFFECT_ACCEPT_RULES_FILE);
  const scope = SHELL_TOOLS.has(toolName) && typeof input.command === 'string' ? shellScope(input.command, baseDir) : undefined;
  const shellPaths = scope === undefined ? undefined : shellCandidates(input.command, scope.dirs);
  const paths = shellPaths ?? mutationTargets(toolName, input, baseDir).map((value) => resolvedTarget(value, baseDir));
  const stateRoots = stateRootsOf(omcRoot, paths);
  const enabled = stateRoots.some((root) => hasEffectState(root));
  const targetWrite = policyTargetReason(toolName, toolInput, rulesPath, baseDir);
  if (targetWrite) return { reason: targetWrite };
  // A name of the rules file is refused in every case. A removal of a .omc directory is refused only while a root it names has effect state.
  if (isEffectRulesWrite(toolName, toolInput, enabled)) {
    return {
      reason:
        `[EFFECT GUARD] ${toolName} writes ${EFFECT_ACCEPT_RULES_FILE} or its directory. The effect rules file is owner-managed: ` +
        'only the owner edits it, so the model cannot remove the guard it applies.',
    };
  }
  for (const root of stateRoots) {
    const journalWrite = journalWriteReason(
      toolName,
      toolInput,
      join(root, 'state', 'effects'),
      baseDir,
      hasEffectState(root),
      root === resolve(omcRoot),
      shellPaths,
    );
    if (journalWrite) return { reason: journalWrite };
  }
  if (scope?.unknown && enabled) {
    return {
      reason:
        `[EFFECT GUARD] this ${toolName} call changes directory or removes files through a value the guard cannot read, ` +
        'while effect state exists. Run it with literal paths.',
    };
  }
  if (
    enabled &&
    SHELL_TOOLS.has(toolName) &&
    typeof input.command === 'string' &&
    isDirectoryWideCleanup(input.command)
  ) {
    return {
      reason:
        `[EFFECT GUARD] this ${toolName} call cleans the whole working tree, which would remove ${EFFECT_ACCEPT_RULES_FILE} ` +
        'or the effect journal. Run it with an explicit path that does not contain owner-managed effect state.',
    };
  }
  if (!isGuardedToolName(toolName)) return undefined;
  const loaded = loadEffectAcceptRules(rulesPath);
  if (loaded.error) {
    return {
      reason:
        `[EFFECT GUARD] the effect rules file is invalid: ${loaded.error}. ` +
        `The ${toolName} call was not run; the owner must fix or remove ${EFFECT_ACCEPT_RULES_FILE}.`,
    };
  }
  const rule = findProtectedRule(loaded.rules, toolName, toolInput);
  if (!rule) return undefined;
  return {
    reason:
      `[EFFECT GUARD] this ${toolName} call performs the protected effect kind "${rule.effect_kind}". ` +
      'Do not run it directly: call effect_commit with effect_kind, a unique effect_id and args, so the provider ' +
      'checks its policy and the journal records the receipt. effect_commit needs OMC_EFFECT_ACCEPT=1.',
  };
}