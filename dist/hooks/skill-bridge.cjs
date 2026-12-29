"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/hooks/learner/bridge.ts
var bridge_exports = {};
__export(bridge_exports, {
  GLOBAL_SKILLS_DIR: () => GLOBAL_SKILLS_DIR2,
  PROJECT_AGENT_SKILLS_SUBDIR: () => PROJECT_AGENT_SKILLS_SUBDIR2,
  PROJECT_SKILLS_SUBDIR: () => PROJECT_SKILLS_SUBDIR2,
  SKILL_EXTENSION: () => SKILL_EXTENSION,
  USER_SKILLS_DIR: () => USER_SKILLS_DIR,
  clearLevenshteinCache: () => clearLevenshteinCache,
  clearSkillMetadataCache: () => clearSkillMetadataCache,
  findSkillFiles: () => findSkillFiles,
  getInjectedSkillPaths: () => getInjectedSkillPaths,
  markSkillsInjected: () => markSkillsInjected,
  matchSkillsForInjection: () => matchSkillsForInjection,
  parseSkillFile: () => parseSkillFile
});
module.exports = __toCommonJS(bridge_exports);
var import_fs11 = require("fs");
var import_path10 = require("path");

// src/lib/worktree-paths.ts
var import_node_async_hooks = require("node:async_hooks");
var import_child_process = require("child_process");
var import_fs = require("fs");
var import_crypto = require("crypto");
var import_os2 = require("os");
var import_path2 = require("path");
var import_url = require("url");

// scripts/lib/regular-file.mjs
var import_node_fs = require("node:fs");
function readFlags() {
  return import_node_fs.constants.O_RDONLY | (import_node_fs.constants.O_NONBLOCK ?? 0) | (import_node_fs.constants.O_NOCTTY ?? 0);
}
function notRegular(path4) {
  const error = new Error(`${path4} is not a regular file`);
  error.code = "ENOTREG";
  return error;
}
function openRegularFile(path4) {
  let fd;
  try {
    fd = (0, import_node_fs.openSync)(path4, readFlags());
  } catch (error) {
    if (error?.code !== "ENOENT" && namesOtherThanRegularFile(path4)) throw notRegular(path4);
    throw error;
  }
  try {
    if (!(0, import_node_fs.fstatSync)(fd).isFile()) throw notRegular(path4);
    return fd;
  } catch (error) {
    (0, import_node_fs.closeSync)(fd);
    throw error;
  }
}
function namesOtherThanRegularFile(path4) {
  try {
    return !(0, import_node_fs.statSync)(path4).isFile();
  } catch {
    return false;
  }
}
function readRegularFile(path4) {
  const fd = openRegularFile(path4);
  try {
    return (0, import_node_fs.readFileSync)(fd, "utf8");
  } finally {
    (0, import_node_fs.closeSync)(fd);
  }
}

// src/utils/config-dir.ts
var import_path = require("path");
var import_os = require("os");
function stripTrailingSep(p) {
  if (!p.endsWith(import_path.sep)) {
    return p;
  }
  return p === (0, import_path.parse)(p).root ? p : p.slice(0, -1);
}
function getDefaultClaudeConfigDir() {
  return stripTrailingSep((0, import_path.normalize)((0, import_path.join)((0, import_os.homedir)(), ".claude")));
}
function getClaudeConfigDir() {
  const home = (0, import_os.homedir)();
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim() || process.env.OMC_CLAUDE_CONFIG_DIR?.trim();
  if (!configured) {
    return getDefaultClaudeConfigDir();
  }
  if (configured === "~") {
    return stripTrailingSep((0, import_path.normalize)(home));
  }
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return stripTrailingSep((0, import_path.normalize)((0, import_path.join)(home, configured.slice(2))));
  }
  return stripTrailingSep((0, import_path.normalize)(configured));
}

// src/lib/worktree-paths.ts
var WORKSPACE_MARKER = ".omc-workspace";
var OmcPaths = {
  ROOT: ".omc",
  STATE: ".omc/state",
  PLANS: ".omc/plans",
  LOGS: ".omc/logs",
  SKILLS: ".omc/skills"
};
var MAX_WORKTREE_CACHE_SIZE = 8;
var worktreeCacheMap = /* @__PURE__ */ new Map();
var gitTopLevelCacheMap = /* @__PURE__ */ new Map();
var superprojectCacheMap = /* @__PURE__ */ new Map();
var canonicalWorkingDirectoryRoots = /* @__PURE__ */ new WeakMap();
var GIT_PROBE_ENVIRONMENT_KEYS = [
  "PATH",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_EXEC_PATH",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_INDEX_FILE",
  "HOME",
  "XDG_CONFIG_HOME"
];
var MAX_GIT_MARKER_BYTES = 4096;
function gitProbeEnvironmentSignature() {
  const fixedEntries = GIT_PROBE_ENVIRONMENT_KEYS.map((key) => JSON.stringify([key, process.env[key] !== void 0, process.env[key] ?? ""]));
  const dynamicEntries = Object.keys(process.env).filter((key) => /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)).sort().map((key) => JSON.stringify([key, process.env[key] !== void 0, process.env[key] ?? ""]));
  return [...fixedEntries, ...dynamicEntries].join("\0");
}
var workspaceCacheMap = /* @__PURE__ */ new Map();
function findWorkspaceRoot(startDir, env = process.env) {
  if (env.OMC_DISABLE_MULTIREPO === "1") return null;
  const effectiveStart = startDir || process.cwd();
  let current;
  try {
    current = (0, import_path2.resolve)(effectiveStart);
  } catch {
    return null;
  }
  if (workspaceCacheMap.has(current)) {
    const cached = workspaceCacheMap.get(current) ?? null;
    workspaceCacheMap.delete(current);
    workspaceCacheMap.set(current, cached);
    return cached;
  }
  const home = (() => {
    try {
      const path4 = (0, import_path2.resolve)((0, import_os2.homedir)());
      try {
        return (0, import_fs.realpathSync)(path4);
      } catch {
        return path4;
      }
    } catch {
      return null;
    }
  })();
  let cursor = current;
  let result = null;
  while (true) {
    if (home && (cursor === home || sameCanonicalPath(cursor, home))) break;
    if ((0, import_fs.existsSync)((0, import_path2.join)(cursor, WORKSPACE_MARKER))) {
      result = cursor;
      break;
    }
    const parent = (0, import_path2.dirname)(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (workspaceCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = workspaceCacheMap.keys().next().value;
    if (oldest !== void 0) workspaceCacheMap.delete(oldest);
  }
  workspaceCacheMap.set(current, result);
  return result;
}
function readWorkspaceMarkerConfig(workspaceRoot) {
  try {
    const raw = readRegularFile((0, import_path2.join)(workspaceRoot, WORKSPACE_MARKER)).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    return {};
  } catch {
    return {};
  }
}
function isDefinitiveNonGitError(error) {
  if (!error || typeof error !== "object") return false;
  const { status, stderr } = error;
  if (status !== 128) return false;
  const output = typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString() : "";
  return /not a git repository/i.test(output);
}
function resolveSuperprojectRoot(cwd) {
  const cacheKey = (0, import_path2.resolve)(cwd);
  if (superprojectCacheMap.has(cacheKey)) {
    const cached = superprojectCacheMap.get(cacheKey);
    if (isStateRootCacheEntryValid(cacheKey, cached)) {
      superprojectCacheMap.delete(cacheKey);
      superprojectCacheMap.set(cacheKey, cached);
      return cached.root;
    }
    superprojectCacheMap.delete(cacheKey);
  }
  let anchor = null;
  let probeCwd = cacheKey;
  let completed = cannotHaveSuperproject(cacheKey);
  for (let depth = 0; !completed && depth < 32; depth++) {
    let superRoot;
    try {
      superRoot = (0, import_child_process.execFileSync)("git", ["rev-parse", "--show-superproject-working-tree"], {
        cwd: probeCwd,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        timeout: 5e3,
        // Force English error text so isDefinitiveNonGitError's stderr match is
        // locale-independent (localized git output otherwise fails to match
        // and mis-classifies a plain "not a repository" as a generic failure).
        env: { ...process.env, LC_ALL: "C" }
      }).trim();
    } catch (error) {
      completed = depth === 0 && isDefinitiveNonGitError(error);
      break;
    }
    if (!superRoot) {
      completed = true;
      break;
    }
    anchor = superRoot;
    probeCwd = superRoot;
  }
  if (completed) {
    if (superprojectCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
      const oldest = superprojectCacheMap.keys().next().value;
      if (oldest !== void 0) superprojectCacheMap.delete(oldest);
    }
    superprojectCacheMap.set(cacheKey, createStateRootCacheEntry(cacheKey, anchor));
  }
  return anchor;
}
var SENSITIVE_DIR_BASENAMES = /* @__PURE__ */ new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".gcloud",
  ".kube",
  "ssh",
  ".pki",
  ".config",
  ".claude",
  ".claude.json",
  ".codex",
  ".gemini",
  ".cursor",
  ".vscode",
  ".ollama",
  ".docker",
  ".npm",
  ".cache",
  ".local",
  "desktop",
  "documents",
  "downloads",
  "pictures",
  "photos",
  "music",
  "movies",
  "videos",
  "public",
  "library"
]);
function sensitiveAbsoluteRoots() {
  const roots = [];
  const temp = (() => {
    try {
      return (0, import_path2.resolve)((0, import_os2.tmpdir)());
    } catch {
      return null;
    }
  })();
  if (temp) roots.push(temp);
  if (process.platform === "win32") {
    const home = (() => {
      try {
        return (0, import_path2.resolve)((0, import_os2.homedir)());
      } catch {
        return null;
      }
    })();
    roots.push("C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData");
    const drive = (home && /^[a-zA-Z]:/.exec(home))?.[0];
    if (drive) roots.push(`${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`, `${drive}\\ProgramData`);
  } else {
    if (process.env.OMC_STATE_TMP_ROOTS_SENSITIVE === "1") roots.push("/tmp", "/private/tmp");
    roots.push("/var", "/usr", "/etc", "/opt", "/private/var");
  }
  return roots;
}
function isFilesystemRoot(dir) {
  return (0, import_path2.dirname)(dir) === dir;
}
function isWithinPath(ancestor, candidate) {
  const rel = (0, import_path2.relative)(ancestor, candidate);
  return rel === "" || !rel.startsWith(`..${import_path2.sep}`) && rel !== ".." && !(0, import_path2.isAbsolute)(rel);
}
function isSensitiveStateLocation(dir) {
  let candidate;
  try {
    candidate = (0, import_path2.resolve)(dir);
    try {
      candidate = (0, import_fs.realpathSync)(candidate);
    } catch {
    }
  } catch {
    return true;
  }
  const home = (() => {
    try {
      const path4 = (0, import_path2.resolve)((0, import_os2.homedir)());
      try {
        return (0, import_fs.realpathSync)(path4);
      } catch {
        return path4;
      }
    } catch {
      return null;
    }
  })();
  let cursor = candidate;
  for (; ; ) {
    const name = (0, import_path2.basename)(cursor);
    const lowerName = name.toLowerCase();
    if (home && cursor === candidate && (cursor === home || process.platform === "win32" && cursor.toLowerCase() === home.toLowerCase())) return true;
    if (name.startsWith(".") && name !== OmcPaths.ROOT) return true;
    if (SENSITIVE_DIR_BASENAMES.has(lowerName)) return true;
    if (isFilesystemRoot(cursor)) break;
    cursor = (0, import_path2.dirname)(cursor);
  }
  if (candidate === "/tmp" || candidate === "/private/tmp") return true;
  if (isFilesystemRoot(candidate)) return true;
  return sensitiveAbsoluteRoots().some((root) => {
    const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    let canonicalRoot = root;
    try {
      canonicalRoot = (0, import_fs.realpathSync)(root);
    } catch {
    }
    const normalizedRoot = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
    return normalizedCandidate === normalizedRoot || isWithinPath(normalizedRoot, normalizedCandidate);
  });
}
function containerTeamOmcRoot(worktreeRoot, env) {
  if (env.OMC_TEAM_IN_CONTAINER !== "1") return null;
  const leaderCwd = env.OMC_TEAM_LEADER_CWD?.trim();
  if (!worktreeRoot || !leaderCwd || !(0, import_path2.isAbsolute)(leaderCwd)) return null;
  if (comparablePath(worktreeRoot) !== comparablePath(leaderCwd)) {
    if (env.OMC_STATE_DIR || findWorkspaceRoot(worktreeRoot, env)) return null;
    return (0, import_path2.join)((0, import_path2.resolve)(worktreeRoot), OmcPaths.ROOT);
  }
  const stateRoot = env.OMC_TEAM_STATE_ROOT?.trim();
  if (!stateRoot || !(0, import_path2.isAbsolute)(stateRoot)) return null;
  const teamRoot = (0, import_path2.resolve)(stateRoot);
  const stateDir = (0, import_path2.dirname)((0, import_path2.dirname)(teamRoot));
  if ((0, import_path2.basename)((0, import_path2.dirname)(teamRoot)) !== "team" || (0, import_path2.basename)(stateDir) !== "state") return null;
  return (0, import_path2.dirname)(stateDir);
}
function comparablePath(path4) {
  const resolved = (0, import_path2.resolve)(path4);
  let canonical = resolved;
  try {
    canonical = (0, import_fs.realpathSync)(resolved);
  } catch {
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}
function resolveNonGitFallbackRoot() {
  const home = (0, import_path2.resolve)((0, import_os2.homedir)());
  if (isFilesystemRoot(home)) {
    throw new Error("Cannot resolve a safe non-git OMC state root: home resolves to the filesystem root.");
  }
  return home;
}
function resolveNonGitStateAnchor(startDir, env = process.env) {
  try {
    const current = (0, import_path2.resolve)(startDir || process.cwd());
    const workspaceRoot = findWorkspaceRoot(current, env);
    if (workspaceRoot && !isSensitiveStateLocation(workspaceRoot)) return workspaceRoot;
    if (isSensitiveStateLocation(current)) return resolveNonGitFallbackRoot();
    return resolveNonGitFallbackRoot();
  } catch {
    return resolveNonGitFallbackRoot();
  }
}
function resolveStateAnchorRoot(worktreeRoot, env = process.env) {
  if (worktreeRoot) return resolveSuperprojectRoot(worktreeRoot) || worktreeRoot;
  return getWorktreeRoot() || resolveNonGitStateAnchor(void 0, env);
}
var worktreePathRenderScope = new import_node_async_hooks.AsyncLocalStorage();
var projectIdentifierOperationScope = new import_node_async_hooks.AsyncLocalStorage();
var gitShowToplevelProbeForTests;
function gitErrorStderr(error) {
  if (!error || typeof error !== "object") {
    return "";
  }
  const err = error;
  if (Buffer.isBuffer(err.stderr)) {
    return err.stderr.toString("utf8");
  }
  if (typeof err.stderr === "string") {
    return err.stderr;
  }
  return typeof err.message === "string" ? err.message : "";
}
function isGitCommandPath(path4) {
  if (typeof path4 !== "string" || path4.length === 0) {
    return false;
  }
  const base = (0, import_path2.basename)(path4);
  return base === "git" || base === "git.exe" || base === "git.cmd" || base === "git.bat";
}
function isConfirmedGitExecutableNotFound(error) {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error;
  if (err.code !== "ENOENT") {
    return false;
  }
  if (err.killed === true) {
    return false;
  }
  if (typeof err.status === "number") {
    return false;
  }
  if (typeof err.signal === "string" && err.signal.length > 0) {
    return false;
  }
  const syscall = typeof err.syscall === "string" ? err.syscall.toLowerCase() : "";
  if (!syscall.includes("spawn")) {
    return false;
  }
  return syscall.includes("git") || isGitCommandPath(err.path);
}
function isNotAGitRepositoryError(error) {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error;
  if (err.code === "ENOENT" || err.code === "ETIMEDOUT" || err.code === "EACCES") {
    return false;
  }
  if (typeof err.signal === "string" && err.signal.length > 0) {
    return false;
  }
  const stderr = gitErrorStderr(error);
  return err.status === 128 && /(?:not a git repository|must be run in a work tree)/i.test(stderr);
}
function formatGitProbeDetail(error) {
  if (!error || typeof error !== "object") {
    return String(error);
  }
  const err = error;
  if (err.code === "ENOENT") {
    return "git executable not found";
  }
  if (err.code === "EACCES") {
    return "git executable not accessible";
  }
  if (err.code === "ETIMEDOUT" || err.killed === true) {
    return "git probe timed out";
  }
  if (typeof err.signal === "string" && err.signal.length > 0) {
    return `git killed by ${err.signal}`;
  }
  const stderr = gitErrorStderr(error).trim();
  if (stderr.length > 0) {
    return stderr.split("\n")[0] ?? stderr;
  }
  if (typeof err.message === "string" && err.message.length > 0) {
    return err.message;
  }
  if (typeof err.status === "number") {
    return `git exited ${err.status}`;
  }
  return "unknown git probe failure";
}
function findGitMetadataDir(start) {
  let current = start;
  for (; ; ) {
    if ((0, import_fs.existsSync)((0, import_path2.join)(current, ".git"))) {
      return current;
    }
    const parent = (0, import_path2.dirname)(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}
function expandPathForCompare(path4) {
  const normalized = (0, import_path2.resolve)(path4);
  try {
    return import_fs.realpathSync.native(normalized);
  } catch {
    try {
      return (0, import_fs.realpathSync)(normalized);
    } catch {
      return null;
    }
  }
}
function canonicalizeExistingPath(path4) {
  try {
    return (0, import_fs.realpathSync)((0, import_path2.resolve)(path4));
  } catch {
    return null;
  }
}
function gitRepositoryComesFromEnvironment() {
  return Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE);
}
function cannotHaveSuperproject(cwd) {
  if (gitRepositoryComesFromEnvironment()) return false;
  const cwdReal = canonicalizeExistingPath(cwd);
  if (cwdReal === null) return false;
  const metadataDir = findGitMetadataDir(cwdReal);
  if (metadataDir === null) return true;
  const parent = (0, import_path2.dirname)(metadataDir);
  return parent === metadataDir || findGitMetadataDir(parent) === null;
}
function sameCanonicalPath(left, right) {
  const a = expandPathForCompare(left);
  const b = expandPathForCompare(right);
  if (!a || !b) {
    return false;
  }
  if (a === b) {
    return true;
  }
  if (process.platform !== "win32") {
    return false;
  }
  const fold = (value) => value.replaceAll("/", "\\").toLowerCase();
  return fold(a) === fold(b);
}
function isCredibleGitWorktreeRoot(root) {
  try {
    if (!(0, import_fs.statSync)(root).isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  const rootReal = canonicalizeExistingPath(root);
  if (!rootReal) {
    return false;
  }
  const metadataDir = findGitMetadataDir(rootReal);
  return metadataDir !== null && sameCanonicalPath(metadataDir, rootReal);
}
function classifyGitShowToplevelStdout(stdout, cwd) {
  const root = stdout.trim();
  if (root.length === 0 || !(0, import_path2.isAbsolute)(root) || !isCredibleGitWorktreeRoot(root)) {
    return { status: "probe_failed", detail: "malformed git toplevel output" };
  }
  const cwdReal = canonicalizeExistingPath(cwd);
  if (!cwdReal) {
    return { status: "probe_failed", detail: "malformed git toplevel output" };
  }
  const metadataDir = findGitMetadataDir(cwdReal);
  if (!metadataDir || !sameCanonicalPath(metadataDir, root)) {
    return { status: "probe_failed", detail: "malformed git toplevel output" };
  }
  return { status: "ok", root: canonicalizeExistingPath(metadataDir) ?? metadataDir };
}
function classifyGitShowToplevelError(error) {
  if (isNotAGitRepositoryError(error)) {
    return { status: "not_a_repository" };
  }
  if (isConfirmedGitExecutableNotFound(error)) {
    return { status: "git_missing" };
  }
  return { status: "probe_failed", detail: formatGitProbeDetail(error) };
}
function runGitShowToplevel(cwd) {
  if (gitShowToplevelProbeForTests) {
    const result = gitShowToplevelProbeForTests(cwd);
    return Buffer.isBuffer(result) ? result.toString("utf8") : result;
  }
  return (0, import_child_process.execFileSync)("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 5e3,
    // Force English error text so isNotAGitRepositoryError's stderr match is
    // locale-independent (localized git output otherwise fails to match and
    // mis-classifies a plain "not a repository" as probe_failed, which then
    // fails closed and breaks callers such as the HUD statusline).
    env: { ...process.env, LC_ALL: "C" }
  });
}
function probeGitTopLevel(cwd) {
  const scope = worktreePathRenderScope.getStore();
  const scopeKey = scope ? canonicalizeExistingPath(cwd) ?? (0, import_path2.resolve)(cwd) : null;
  if (scope && scopeKey) {
    const cached = scope.gitTopLevelProbes.get(scopeKey);
    if (cached) return cached;
  }
  let result;
  try {
    result = classifyGitShowToplevelStdout(runGitShowToplevel(cwd), cwd);
  } catch (error) {
    result = classifyGitShowToplevelError(error);
  }
  if (scope && scopeKey) {
    scope.gitTopLevelProbes.set(scopeKey, result);
  }
  return result;
}
function gitMetadataFileSignature(path4) {
  try {
    const metadata = (0, import_fs.statSync)(path4);
    return [
      path4,
      metadata.dev,
      metadata.ino,
      metadata.mode,
      metadata.size,
      metadata.mtimeMs,
      metadata.ctimeMs
    ].join(":");
  } catch {
    return `${path4}:missing`;
  }
}
function readGitMarker(path4) {
  let descriptor;
  try {
    if (!(0, import_fs.lstatSync)(path4).isFile()) return null;
    descriptor = openRegularFile(path4);
    const buffer = Buffer.alloc(MAX_GIT_MARKER_BYTES);
    const bytesRead = (0, import_fs.readSync)(descriptor, buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (descriptor !== void 0) (0, import_fs.closeSync)(descriptor);
  }
}
function commonGitDirectorySignature(linkedGitDir) {
  const commondirPath = (0, import_path2.join)(linkedGitDir, "commondir");
  try {
    if (!(0, import_fs.existsSync)(commondirPath)) return `${commondirPath}:absent`;
    const marker = readGitMarker(commondirPath);
    if (marker === null) return `${commondirPath}:unreadable`;
    const commonDir = canonicalizeExistingPath((0, import_path2.resolve)(linkedGitDir, marker.trim()));
    if (!commonDir || !(0, import_fs.statSync)(commonDir).isDirectory()) {
      return `${commondirPath}:invalid:${marker}`;
    }
    return [
      commonDir,
      gitMetadataFileSignature(commonDir),
      gitMetadataFileSignature((0, import_path2.join)(commonDir, "HEAD")),
      gitMetadataFileSignature((0, import_path2.join)(commonDir, "index")),
      gitMetadataFileSignature((0, import_path2.join)(commonDir, "config"))
    ].join(":");
  } catch {
    return `${commondirPath}:invalid`;
  }
}
function getGitMetadataSnapshot(cwd) {
  const metadataDir = findGitMetadataDir(canonicalizeExistingPath(cwd) ?? (0, import_path2.resolve)(cwd));
  if (!metadataDir) return null;
  const canonicalDirectory = canonicalizeExistingPath(metadataDir);
  if (!canonicalDirectory) return null;
  const gitPath = (0, import_path2.join)(canonicalDirectory, ".git");
  try {
    const metadata = (0, import_fs.statSync)(gitPath);
    const marker = metadata.isFile() ? readGitMarker(gitPath) : "";
    if (marker === null) return null;
    let metadataPath = gitPath;
    let linkedGitDirSignature = "";
    if (metadata.isFile()) {
      const gitDirMatch = /^\s*gitdir:\s*(.+?)\s*$/im.exec(marker);
      if (!gitDirMatch?.[1]) return null;
      const linkedGitDir = (0, import_path2.resolve)(canonicalDirectory, gitDirMatch[1].trim());
      const linkedGitDirReal = canonicalizeExistingPath(linkedGitDir);
      if (!linkedGitDirReal || !(0, import_fs.statSync)(linkedGitDirReal).isDirectory()) return null;
      metadataPath = linkedGitDirReal;
      linkedGitDirSignature = [
        linkedGitDirReal,
        gitMetadataFileSignature(linkedGitDirReal),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "HEAD")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "index")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "config")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "config.worktree")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "commondir")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "gitdir")),
        commonGitDirectorySignature(linkedGitDirReal)
      ].join(":");
    }
    const gitPathReal = canonicalizeExistingPath(gitPath) ?? (0, import_path2.resolve)(gitPath);
    const metadataPathReal = canonicalizeExistingPath(metadataPath) ?? (0, import_path2.resolve)(metadataPath);
    const signature = [
      gitPathReal,
      gitMetadataFileSignature(gitPath),
      marker,
      linkedGitDirSignature,
      metadataPathReal,
      gitMetadataFileSignature((0, import_path2.join)(metadataPathReal, "HEAD")),
      gitMetadataFileSignature((0, import_path2.join)(metadataPathReal, "index")),
      gitMetadataFileSignature((0, import_path2.join)(metadataPathReal, "config")),
      gitMetadataFileSignature((0, import_path2.join)(metadataPathReal, "config.worktree"))
    ].join(":");
    return { directory: canonicalDirectory, signature };
  } catch {
    return null;
  }
}
function getGitTopologySignature(cwd) {
  const start = canonicalizeExistingPath(cwd) ?? (0, import_path2.resolve)(cwd);
  const signatures = [];
  let cursor = start;
  for (; ; ) {
    const gitPath = (0, import_path2.join)(cursor, ".git");
    if ((0, import_fs.existsSync)(gitPath)) {
      let metadataPath = gitPath;
      let marker = "";
      try {
        if ((0, import_fs.statSync)(gitPath).isFile()) {
          marker = readGitMarker(gitPath) ?? "<unreadable>";
          const gitDirMatch = /^\s*gitdir:\s*(.+?)\s*$/im.exec(marker);
          if (gitDirMatch?.[1]) metadataPath = (0, import_path2.resolve)(cursor, gitDirMatch[1].trim());
        }
      } catch {
      }
      const metadataReal = canonicalizeExistingPath(metadataPath) ?? (0, import_path2.resolve)(metadataPath);
      signatures.push([
        cursor,
        gitMetadataFileSignature(gitPath),
        marker,
        gitMetadataFileSignature((0, import_path2.join)(metadataReal, "HEAD")),
        gitMetadataFileSignature((0, import_path2.join)(metadataReal, "index")),
        gitMetadataFileSignature((0, import_path2.join)(metadataReal, "config")),
        gitMetadataFileSignature((0, import_path2.join)(metadataReal, "config.worktree")),
        commonGitDirectorySignature(metadataReal)
      ].join(":"));
    }
    const parent = (0, import_path2.dirname)(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return signatures.join("|");
}
function createStateRootCacheEntry(cwd, root) {
  return {
    root,
    metadataSignature: getGitMetadataSnapshot(cwd)?.signature ?? null,
    topologySignature: getGitTopologySignature(cwd),
    environmentSignature: gitProbeEnvironmentSignature()
  };
}
function isStateRootCacheEntryValid(cwd, entry) {
  return entry.metadataSignature === (getGitMetadataSnapshot(cwd)?.signature ?? null) && entry.topologySignature === getGitTopologySignature(cwd) && entry.environmentSignature === gitProbeEnvironmentSignature();
}
function isGitTopLevelCacheEntryValid(cwd, cached) {
  const current = getGitMetadataSnapshot(cwd);
  if (!current || current.signature !== cached.metadataSignature) return false;
  if (cached.topologySignature !== getGitTopologySignature(cwd)) return false;
  if (cached.environmentSignature !== gitProbeEnvironmentSignature()) return false;
  if (!sameCanonicalPath(current.directory, cached.metadataDir)) return false;
  if (!sameCanonicalPath(current.directory, cached.root)) return false;
  return isCredibleGitWorktreeRoot(cached.root);
}
function cacheGitTopLevel(key, root, cwd) {
  const metadata = getGitMetadataSnapshot(cwd);
  if (!metadata || !sameCanonicalPath(metadata.directory, root)) return;
  if (gitTopLevelCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = gitTopLevelCacheMap.keys().next().value;
    if (oldest !== void 0) gitTopLevelCacheMap.delete(oldest);
  }
  gitTopLevelCacheMap.set(key, {
    root,
    metadataDir: metadata.directory,
    metadataSignature: metadata.signature,
    topologySignature: getGitTopologySignature(cwd),
    environmentSignature: gitProbeEnvironmentSignature()
  });
}
function getGitTopLevel(cwd) {
  const effectiveCwd = cwd || process.cwd();
  const cwdReal = canonicalizeExistingPath(effectiveCwd);
  const key = cwdReal ?? (0, import_path2.resolve)(effectiveCwd);
  const cached = gitTopLevelCacheMap.get(key);
  if (cached) {
    if (isGitTopLevelCacheEntryValid(effectiveCwd, cached)) {
      gitTopLevelCacheMap.delete(key);
      gitTopLevelCacheMap.set(key, cached);
      return cached.root;
    }
    gitTopLevelCacheMap.delete(key);
  }
  if (cwdReal !== null && findGitMetadataDir(cwdReal) === null) return null;
  const probe = probeGitTopLevel(effectiveCwd);
  if (probe.status !== "ok") return null;
  cacheGitTopLevel(key, probe.root, effectiveCwd);
  return probe.root;
}
function getWorktreeRoot(cwd) {
  const effectiveCwd = cwd || process.cwd();
  if (worktreeCacheMap.has(effectiveCwd)) {
    const cached = worktreeCacheMap.get(effectiveCwd);
    if (isStateRootCacheEntryValid(effectiveCwd, cached) && cached.root !== null && isCredibleGitWorktreeRoot(cached.root)) {
      worktreeCacheMap.delete(effectiveCwd);
      worktreeCacheMap.set(effectiveCwd, cached);
      return cached.root;
    }
    worktreeCacheMap.delete(effectiveCwd);
  }
  const root = resolveSuperprojectRoot(effectiveCwd) || getGitTopLevel(effectiveCwd);
  if (!root) {
    return null;
  }
  if (worktreeCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = worktreeCacheMap.keys().next().value;
    if (oldest !== void 0) {
      worktreeCacheMap.delete(oldest);
    }
  }
  worktreeCacheMap.set(effectiveCwd, createStateRootCacheEntry(effectiveCwd, root));
  return root;
}
var dualDirWarnings = /* @__PURE__ */ new Set();
function discoverCentralizedDirFromSettings() {
  const candidates = [];
  try {
    candidates.push((0, import_path2.join)(getClaudeConfigDir(), "settings.json"));
  } catch {
  }
  try {
    const cw = process.cwd();
    candidates.push((0, import_path2.join)(cw, ".claude", "settings.json"));
    candidates.push((0, import_path2.join)(cw, ".claude", "settings.local.json"));
  } catch {
  }
  for (const p of candidates) {
    try {
      const raw = readRegularFile(p);
      const parsed = JSON.parse(raw);
      const env = parsed?.env;
      const val = env?.OMC_STATE_DIR;
      if (typeof val === "string" && val.trim()) return val.trim();
    } catch {
    }
  }
  return null;
}
function getProjectIdentifier(worktreeRoot, env = process.env) {
  const root = worktreeRoot || getGitTopLevel() || process.cwd();
  const operationScope = projectIdentifierOperationScope.getStore();
  const operationScopeKey = operationScope ? canonicalizeExistingPath(root) ?? (0, import_path2.resolve)(root) : null;
  if (operationScope && operationScopeKey) {
    const cached = operationScope.get(operationScopeKey);
    if (cached !== void 0) return cached;
  }
  const scope = worktreePathRenderScope.getStore();
  const scopeKey = scope ? canonicalizeExistingPath(root) ?? (0, import_path2.resolve)(root) : null;
  if (scope && scopeKey) {
    const cached = scope.projectIdentifiers.get(scopeKey);
    if (cached !== void 0) return cached;
  }
  const workspaceRoot = findWorkspaceRoot(root, env);
  if (workspaceRoot) {
    const cfg = readWorkspaceMarkerConfig(workspaceRoot);
    if (cfg.id && typeof cfg.id === "string" && cfg.id.trim()) {
      const safeId = cfg.id.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
      const hash3 = (0, import_crypto.createHash)("sha256").update(safeId).digest("hex").slice(0, 16);
      const identifier3 = `${safeId}-${hash3}`;
      if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier3);
      if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier3);
      return identifier3;
    }
    const hash2 = (0, import_crypto.createHash)("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
    const dirName2 = (0, import_path2.basename)(workspaceRoot).replace(/[^a-zA-Z0-9_-]/g, "_");
    const identifier2 = `${dirName2}-${hash2}`;
    if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier2);
    if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier2);
    return identifier2;
  }
  let remoteUrl = "";
  try {
    remoteUrl = (0, import_child_process.execFileSync)("git", ["remote", "get-url", "origin"], {
      cwd: root,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: 5e3
    }).trim();
  } catch {
  }
  let primaryRoot = root;
  try {
    const commonDir = (0, import_child_process.execFileSync)("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: root,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: 5e3
    }).trim();
    const isGitDir = (0, import_path2.basename)(commonDir) === ".git";
    const isSubmodule = commonDir.includes(`${import_path2.sep}.git${import_path2.sep}modules`);
    if (isGitDir && !isSubmodule) {
      const resolved = (0, import_path2.dirname)(commonDir);
      if (resolved && resolved !== root) {
        primaryRoot = resolved;
      }
    }
  } catch {
  }
  const source = remoteUrl || primaryRoot;
  const hash = (0, import_crypto.createHash)("sha256").update(source).digest("hex").slice(0, 16);
  const dirName = (0, import_path2.basename)(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, "_");
  const identifier = `${dirName}-${hash}`;
  if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier);
  if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier);
  return identifier;
}
function getOmcRoot(worktreeRoot, env = process.env, warn = console.warn) {
  const containerRoot = containerTeamOmcRoot(worktreeRoot, env);
  if (containerRoot) return containerRoot;
  const customDir = env.OMC_STATE_DIR;
  if (customDir) {
    const root2 = worktreeRoot || getGitTopLevel() || process.cwd();
    const workspaceRoot = findWorkspaceRoot(root2, env);
    const gitTopLevel = getGitTopLevel(root2);
    const projectId = !gitTopLevel && !workspaceRoot ? "non-git" : getProjectIdentifier(root2, env);
    const centralizedPath = (0, import_path2.join)(customDir, projectId);
    const legacyPath = (0, import_path2.join)(root2, OmcPaths.ROOT);
    const warningKey = `${legacyPath}:${centralizedPath}`;
    if (!dualDirWarnings.has(warningKey) && (0, import_fs.existsSync)(legacyPath) && (0, import_fs.existsSync)(centralizedPath)) {
      dualDirWarnings.add(warningKey);
      warn(
        `[omc] Both legacy state dir (${legacyPath}) and centralized state dir (${centralizedPath}) exist. Using centralized dir. Consider migrating data from the legacy dir and removing it.`
      );
    }
    return centralizedPath;
  }
  const workspaceAnchor = findWorkspaceRoot(worktreeRoot, env);
  if (workspaceAnchor && !isSensitiveStateLocation(workspaceAnchor)) {
    try {
      const legacyPathW = (0, import_path2.join)(workspaceAnchor, OmcPaths.ROOT);
      const discoveredCentral = discoverCentralizedDirFromSettings();
      if (discoveredCentral) {
        const wsCfg = readWorkspaceMarkerConfig(workspaceAnchor);
        let projectIdW;
        if (wsCfg.id && typeof wsCfg.id === "string" && wsCfg.id.trim()) {
          const safeId = wsCfg.id.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
          projectIdW = `${safeId}-${(0, import_crypto.createHash)("sha256").update(safeId).digest("hex").slice(0, 16)}`;
        } else {
          projectIdW = `${(0, import_path2.basename)(workspaceAnchor).replace(/[^a-zA-Z0-9_-]/g, "_")}-${(0, import_crypto.createHash)("sha256").update(workspaceAnchor).digest("hex").slice(0, 16)}`;
        }
        const centralizedPathW = (0, import_path2.join)(discoveredCentral, projectIdW);
        const warningKeyW = `${legacyPathW}:${centralizedPathW}`;
        if (!dualDirWarnings.has(warningKeyW) && (0, import_fs.existsSync)(legacyPathW) && (0, import_fs.existsSync)(centralizedPathW)) {
          dualDirWarnings.add(warningKeyW);
          warn(
            `[omc] Both legacy state dir (${legacyPathW}) and centralized state dir (${centralizedPathW}) exist. Using legacy dir (OMC_STATE_DIR not set in this process). Set OMC_STATE_DIR via settings.json env to use centralized dir consistently.`
          );
        }
      }
    } catch {
    }
    return (0, import_path2.join)(workspaceAnchor, OmcPaths.ROOT);
  }
  const root = resolveStateAnchorRoot(worktreeRoot, env);
  if (!getGitTopLevel(root)) {
    return (0, import_path2.join)(resolveNonGitStateAnchor(root, env), OmcPaths.ROOT);
  }
  try {
    const legacyPath = (0, import_path2.join)(root, OmcPaths.ROOT);
    const discoveredCentral = discoverCentralizedDirFromSettings();
    if (discoveredCentral) {
      const projectId = getProjectIdentifier(root, env);
      const centralizedPath = (0, import_path2.join)(discoveredCentral, projectId);
      const warningKey = `${legacyPath}:${centralizedPath}`;
      if (!dualDirWarnings.has(warningKey) && (0, import_fs.existsSync)(legacyPath) && (0, import_fs.existsSync)(centralizedPath)) {
        dualDirWarnings.add(warningKey);
        warn(
          `[omc] Both legacy state dir (${legacyPath}) and centralized state dir (${centralizedPath}) exist. Using legacy dir (OMC_STATE_DIR not set in this process). Set OMC_STATE_DIR via settings.json env to use centralized dir consistently.`
        );
      }
    }
  } catch {
  }
  return (0, import_path2.join)(root, OmcPaths.ROOT);
}
function callerVisibleTrustedRootLabel(trustedRoot) {
  const label = (0, import_path2.basename)(trustedRoot);
  return label.length > 0 ? label : "current repository";
}
function attachCanonicalWorkingDirectoryRoots(target, providedRoot, trustedRoot) {
  canonicalWorkingDirectoryRoots.set(target, { providedRoot, trustedRoot });
}
function canonicalRootAliases(root) {
  if (root.length === 0) {
    return [];
  }
  const aliases = /* @__PURE__ */ new Set([root]);
  try {
    aliases.add((0, import_url.pathToFileURL)(root).href);
  } catch {
  }
  try {
    const real = (0, import_fs.realpathSync)(root);
    aliases.add(real);
    aliases.add((0, import_url.pathToFileURL)(real).href);
  } catch {
  }
  if (import_path2.sep === "\\") {
    aliases.add(root.replaceAll("\\", "/"));
  }
  return [...aliases].sort((a, b) => b.length - a.length);
}
function redactCanonicalRoots(text, providedRoot, trustedRoot) {
  let redacted = text;
  const roots = [...canonicalRootAliases(providedRoot), ...canonicalRootAliases(trustedRoot)].sort((a, b) => b.length - a.length);
  for (const root of roots) {
    redacted = redacted.split(root).join("<redacted>");
  }
  return redacted;
}
function redactErrorStack(stack, providedRoot, trustedRoot) {
  const newline = stack.includes("\r\n") ? "\r\n" : "\n";
  const lines = stack.split(/\r?\n/);
  if (lines.length <= 1) {
    return stack;
  }
  const [header, ...frames] = lines;
  return [header, ...frames.map((frame) => redactCanonicalRoots(frame, providedRoot, trustedRoot))].join(newline);
}
var ForeignWorkingDirectoryError = class extends Error {
  callerLabel;
  constructor(providedRoot, trustedRoot, callerLabel) {
    super(
      `workingDirectory '${callerLabel}' belongs to a different repository than '${callerVisibleTrustedRootLabel(trustedRoot)}' and was not used. Cross-repository access is not permitted; pass a path inside the current repository or start the session there.`
    );
    this.name = "ForeignWorkingDirectoryError";
    this.callerLabel = callerLabel;
    attachCanonicalWorkingDirectoryRoots(this, providedRoot, trustedRoot);
    Object.defineProperty(this, "stack", {
      value: redactErrorStack(this.stack ?? `${this.name}: ${this.message}`, providedRoot, trustedRoot),
      enumerable: false,
      configurable: true,
      writable: true
    });
  }
  toJSON() {
    return {
      name: this.name,
      message: this.message,
      callerLabel: this.callerLabel
    };
  }
  [/* @__PURE__ */ Symbol.for("nodejs.util.inspect.custom")]() {
    return this.stack ?? `${this.name}: ${this.message}`;
  }
};

// src/hooks/learner/constants.ts
var import_path7 = require("path");

// src/lib/security-config.ts
var import_fs5 = require("fs");
var import_path6 = require("path");

// scripts/lib/utf8-bom.mjs
function stripLeadingUtf8Bom(content) {
  return content.startsWith("\uFEFF") ? content.slice(1) : content;
}

// src/utils/jsonc.ts
function parseJsonc(content) {
  const cleaned = stripJsoncComments(content);
  return JSON.parse(cleaned);
}
function stripJsoncComments(content) {
  return stripTrailingCommas(stripComments(stripLeadingUtf8Bom(content)));
}
function stripComments(content) {
  let result = "";
  let i = 0;
  while (i < content.length) {
    if (content[i] === "/" && content[i + 1] === "/") {
      while (i < content.length && content[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (content[i] === "/" && content[i + 1] === "*") {
      i += 2;
      while (i < content.length && !(content[i] === "*" && content[i + 1] === "/")) {
        i++;
      }
      if (i >= content.length) throw new SyntaxError("Unterminated JSONC block comment");
      i += 2;
      result += " ";
      continue;
    }
    if (content[i] === '"') {
      result += content[i];
      i++;
      while (i < content.length && content[i] !== '"') {
        if (content[i] === "\\") {
          result += content[i];
          i++;
          if (i < content.length) {
            result += content[i];
            i++;
          }
          continue;
        }
        result += content[i];
        i++;
      }
      if (i < content.length) {
        result += content[i];
        i++;
      }
      continue;
    }
    result += content[i];
    i++;
  }
  return result;
}
function stripTrailingCommas(content) {
  let result = "";
  let i = 0;
  while (i < content.length) {
    if (content[i] === '"') {
      result += content[i];
      i++;
      while (i < content.length && content[i] !== '"') {
        if (content[i] === "\\") {
          result += content[i];
          i++;
          if (i < content.length) {
            result += content[i];
            i++;
          }
          continue;
        }
        result += content[i];
        i++;
      }
      if (i < content.length) {
        result += content[i];
        i++;
      }
      continue;
    }
    if (content[i] === ",") {
      let j = i + 1;
      while (j < content.length && /\s/.test(content[j])) {
        j++;
      }
      if (content[j] === "}" || content[j] === "]") {
        i++;
        continue;
      }
    }
    result += content[i];
    i++;
  }
  return result;
}

// src/utils/paths.ts
var import_path5 = require("path");
var import_fs4 = require("fs");
var import_os4 = require("os");

// src/utils/cache-occupancy.ts
var import_fs2 = require("fs");
var import_os3 = require("os");
var import_promises = require("fs/promises");
var import_crypto2 = require("crypto");
var import_path3 = require("path");
var FOREIGN_RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1e3;
var RENEW_INTERVAL_MS = 24 * 60 * 60 * 1e3;

// src/utils/plugin-cache-validation.ts
var import_path4 = require("path");
var import_fs3 = require("fs");
var PLUGIN_ROOT_REQUIREMENTS = [(0, import_path4.join)("hooks", "hooks.json"), (0, import_path4.join)("scripts", "run.cjs"), "scripts"];

// src/utils/paths.ts
function getConfigDir() {
  if (process.platform === "win32") {
    return process.env.APPDATA || (0, import_path5.join)((0, import_os4.homedir)(), "AppData", "Roaming");
  }
  return process.env.XDG_CONFIG_HOME || (0, import_path5.join)((0, import_os4.homedir)(), ".config");
}
function getStateDir() {
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA || (0, import_path5.join)((0, import_os4.homedir)(), "AppData", "Local");
  }
  return process.env.XDG_STATE_HOME || (0, import_path5.join)((0, import_os4.homedir)(), ".local", "state");
}
function prefersXdgOmcDirs() {
  return process.platform !== "win32" && process.platform !== "darwin";
}
function getUserHomeDir() {
  if (process.platform === "win32") {
    return process.env.USERPROFILE || process.env.HOME || (0, import_os4.homedir)();
  }
  return process.env.HOME || (0, import_os4.homedir)();
}
function getLegacyOmcDir() {
  return (0, import_path5.join)(getUserHomeDir(), ".omc");
}
function getGlobalOmcConfigRoot() {
  const explicitRoot = process.env.OMC_HOME?.trim();
  if (explicitRoot) {
    return explicitRoot;
  }
  if (prefersXdgOmcDirs()) {
    return (0, import_path5.join)(getConfigDir(), "omc");
  }
  return getLegacyOmcDir();
}
function getGlobalOmcStateRoot() {
  const explicitRoot = process.env.OMC_HOME?.trim();
  if (explicitRoot) {
    return (0, import_path5.join)(explicitRoot, "state");
  }
  if (prefersXdgOmcDirs()) {
    return (0, import_path5.join)(getStateDir(), "omc");
  }
  return (0, import_path5.join)(getLegacyOmcDir(), "state");
}
function getGlobalOmcConfigPath(...segments) {
  return (0, import_path5.join)(getGlobalOmcConfigRoot(), ...segments);
}
function getGlobalOmcStatePath(...segments) {
  return (0, import_path5.join)(getGlobalOmcStateRoot(), ...segments);
}
function getLegacyOmcPath(...segments) {
  return (0, import_path5.join)(getLegacyOmcDir(), ...segments);
}
function dedupePaths(paths) {
  return [...new Set(paths)];
}
function getGlobalOmcConfigCandidates(...segments) {
  if (process.env.OMC_HOME?.trim()) {
    return [getGlobalOmcConfigPath(...segments)];
  }
  return dedupePaths([
    getGlobalOmcConfigPath(...segments),
    getLegacyOmcPath(...segments)
  ]);
}
var OCCUPIED_CODES = new Set(
  process.platform === "win32" ? ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "EPERM", "EACCES"] : ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR"]
);
var STALE_THRESHOLD_MS = 10 * 60 * 1e3;

// src/lib/security-config.ts
var DEFAULTS = {
  restrictToolPaths: false,
  pythonSandbox: false,
  disableProjectSkills: false,
  disableAutoUpdate: false,
  hardMaxIterations: 500,
  disableRemoteMcp: false,
  disableExternalLLM: false
};
var TIGHTENING_FLAGS = [
  "restrictToolPaths",
  "pythonSandbox",
  "disableProjectSkills",
  "disableAutoUpdate",
  "disableRemoteMcp",
  "disableExternalLLM"
];
var STRICT_OVERRIDES = {
  restrictToolPaths: true,
  pythonSandbox: true,
  disableProjectSkills: true,
  disableAutoUpdate: true,
  hardMaxIterations: 200,
  disableRemoteMcp: true,
  disableExternalLLM: true
};
var cachedConfig = null;
function sanitizeSecurityOverrides(raw) {
  const result = {};
  if (typeof raw.restrictToolPaths === "boolean") result.restrictToolPaths = raw.restrictToolPaths;
  if (typeof raw.pythonSandbox === "boolean") result.pythonSandbox = raw.pythonSandbox;
  if (typeof raw.disableProjectSkills === "boolean") result.disableProjectSkills = raw.disableProjectSkills;
  if (typeof raw.disableAutoUpdate === "boolean") result.disableAutoUpdate = raw.disableAutoUpdate;
  if (typeof raw.disableRemoteMcp === "boolean") result.disableRemoteMcp = raw.disableRemoteMcp;
  if (typeof raw.disableExternalLLM === "boolean") result.disableExternalLLM = raw.disableExternalLLM;
  const hardMaxIterations = raw.hardMaxIterations;
  if (typeof hardMaxIterations === "number" && Number.isInteger(hardMaxIterations) && hardMaxIterations >= 0) {
    result.hardMaxIterations = hardMaxIterations;
  }
  return result;
}
function readSecurityOverrides(configPath) {
  if (!(0, import_fs5.existsSync)(configPath)) return {};
  try {
    const content = (0, import_fs5.readFileSync)(configPath, "utf-8");
    const parsed = parseJsonc(content);
    if (parsed?.security && typeof parsed.security === "object" && !Array.isArray(parsed.security)) {
      return sanitizeSecurityOverrides(parsed.security);
    }
  } catch {
  }
  return {};
}
function loadSecurityFromConfigFiles(projectDir = process.cwd()) {
  const user = readSecurityOverrides((0, import_path6.join)(getConfigDir(), "claude-omc", "config.jsonc"));
  const project = readSecurityOverrides((0, import_path6.join)(projectDir, ".claude", "omc.jsonc"));
  const merged = { ...user };
  for (const flag of TIGHTENING_FLAGS) {
    if (project[flag] === true) merged[flag] = true;
  }
  const projectCap = project.hardMaxIterations;
  if (projectCap !== void 0 && projectCap > 0) {
    const currentCap = merged.hardMaxIterations ?? DEFAULTS.hardMaxIterations;
    if (currentCap === 0 || projectCap < currentCap) merged.hardMaxIterations = projectCap;
  }
  return merged;
}
function getSecurityConfig(projectDir) {
  if (projectDir === void 0 && cachedConfig) return cachedConfig;
  const isStrict = process.env.OMC_SECURITY === "strict";
  const base = isStrict ? { ...STRICT_OVERRIDES } : { ...DEFAULTS };
  const fileOverrides = loadSecurityFromConfigFiles(projectDir);
  let resolved;
  if (isStrict) {
    resolved = {
      restrictToolPaths: base.restrictToolPaths || (fileOverrides.restrictToolPaths ?? false),
      pythonSandbox: base.pythonSandbox || (fileOverrides.pythonSandbox ?? false),
      disableProjectSkills: base.disableProjectSkills || (fileOverrides.disableProjectSkills ?? false),
      disableAutoUpdate: base.disableAutoUpdate || (fileOverrides.disableAutoUpdate ?? false),
      disableRemoteMcp: base.disableRemoteMcp || (fileOverrides.disableRemoteMcp ?? false),
      disableExternalLLM: base.disableExternalLLM || (fileOverrides.disableExternalLLM ?? false),
      hardMaxIterations: Math.min(base.hardMaxIterations, typeof fileOverrides.hardMaxIterations === "number" && fileOverrides.hardMaxIterations > 0 ? fileOverrides.hardMaxIterations : base.hardMaxIterations)
    };
  } else {
    resolved = {
      restrictToolPaths: fileOverrides.restrictToolPaths ?? base.restrictToolPaths,
      pythonSandbox: fileOverrides.pythonSandbox ?? base.pythonSandbox,
      disableProjectSkills: fileOverrides.disableProjectSkills ?? base.disableProjectSkills,
      disableAutoUpdate: fileOverrides.disableAutoUpdate ?? base.disableAutoUpdate,
      disableRemoteMcp: fileOverrides.disableRemoteMcp ?? base.disableRemoteMcp,
      disableExternalLLM: fileOverrides.disableExternalLLM ?? base.disableExternalLLM,
      hardMaxIterations: fileOverrides.hardMaxIterations ?? base.hardMaxIterations
    };
  }
  if (projectDir === void 0) cachedConfig = resolved;
  return resolved;
}

// src/utils/debug-flag.ts
var DISABLED_VALUES = /* @__PURE__ */ new Set(["", "0", "false"]);
function isDebugEnabled(scope) {
  const raw = process.env.OMC_DEBUG;
  if (raw === void 0) return false;
  const value = raw.trim().toLowerCase();
  if (DISABLED_VALUES.has(value)) return false;
  if (value === "1" || value === "true") return true;
  if (!scope) return false;
  const wanted = scope.trim().toLowerCase();
  return value.split(",").some((entry) => entry.trim() === wanted);
}

// src/hooks/learner/constants.ts
var USER_SKILLS_DIR = (0, import_path7.join)(getClaudeConfigDir(), "skills", "omc-learned");
var GLOBAL_SKILLS_DIR = getGlobalOmcConfigPath("skills");
var PROJECT_SKILLS_SUBDIR = OmcPaths.SKILLS;
function projectSkillsDisabledBySecurity(projectRoot) {
  return getSecurityConfig(projectRoot).disableProjectSkills;
}
function trustProjectSkills(projectRoot) {
  if (projectSkillsDisabledBySecurity(projectRoot)) return false;
  const value = String(process.env.OMC_TRUST_PROJECT_SKILLS ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(value);
}
var PROJECT_AGENT_SKILLS_SUBDIR = (0, import_path7.join)(".agents", "skills");
var DEBUG_ENABLED = isDebugEnabled("learner");

// src/utils/frontmatter.ts
function unquoteYamlScalar(value) {
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  if (value.startsWith("'") && value.endsWith("'"))
    return value.slice(1, -1).replace(/''/g, "'");
  return value;
}
function splitFlowSequenceItems(inner) {
  const items = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i];
    if (quote) {
      current += char;
      if (quote === '"' && char === "\\" && i + 1 < inner.length) {
        current += inner[++i];
      } else if (quote === "'" && char === "'" && inner[i + 1] === "'") {
        current += inner[++i];
      } else if (char === quote) {
        quote = null;
      }
    } else if ((char === '"' || char === "'") && current.trim() === "") {
      quote = char;
      current += char;
    } else if (char === ",") {
      items.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  items.push(current);
  return items;
}

// src/hooks/learner/parser.ts
function parseYamlMetadata(yamlContent) {
  const lines = yamlContent.split(/\r?\n/);
  const metadata = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) {
      i++;
      continue;
    }
    const key = line.slice(0, colonIndex).trim();
    const rawValue = line.slice(colonIndex + 1).trim();
    switch (key) {
      case "id":
        metadata.id = parseStringValue(rawValue);
        break;
      case "name":
        metadata.name = parseStringValue(rawValue);
        break;
      case "description":
        metadata.description = parseStringValue(rawValue);
        break;
      case "source":
        metadata.source = parseStringValue(rawValue);
        break;
      case "createdAt":
        metadata.createdAt = parseStringValue(rawValue);
        break;
      case "sessionId":
        metadata.sessionId = parseStringValue(rawValue);
        break;
      case "model":
        metadata.model = parseStringValue(rawValue);
        break;
      case "agent":
        metadata.agent = parseStringValue(rawValue);
        break;
      case "matching":
        metadata.matching = parseStringValue(rawValue);
        break;
      case "quality":
        metadata.quality = parseInt(rawValue, 10) || void 0;
        break;
      case "usageCount":
        metadata.usageCount = parseInt(rawValue, 10) || 0;
        break;
      case "triggers":
      case "tags": {
        const { value, consumed } = parseArrayValue(rawValue, lines, i);
        if (key === "triggers") {
          metadata.triggers = normalizeStringArray(value);
        } else {
          metadata.tags = normalizeStringArray(value);
        }
        i += consumed - 1;
        break;
      }
    }
    i++;
  }
  return metadata;
}
function parseStringValue(value) {
  if (!value) return "";
  const unquoted = unquoteYamlScalar(value);
  return value.startsWith('"') && value.endsWith('"') ? unquoted.replace(/\\"/g, '"') : unquoted;
}
function normalizeStringArray(value) {
  const values = Array.isArray(value) ? value : [value];
  return values.map((item) => item.trim()).filter(Boolean);
}
function parseArrayValue(rawValue, lines, currentIndex) {
  if (rawValue.startsWith("[")) {
    const endIdx = rawValue.lastIndexOf("]");
    if (endIdx === -1) return { value: [], consumed: 1 };
    const content = rawValue.slice(1, endIdx).trim();
    if (!content) return { value: [], consumed: 1 };
    const items = splitFlowSequenceItems(content).map((s) => parseStringValue(s.trim())).filter(Boolean);
    return { value: items, consumed: 1 };
  }
  if (!rawValue || rawValue === "") {
    const items = [];
    let consumed = 1;
    for (let j = currentIndex + 1; j < lines.length; j++) {
      const nextLine = lines[j];
      const arrayMatch = nextLine.match(/^\s*-\s*(.*)$/);
      if (arrayMatch) {
        const itemValue = parseStringValue(arrayMatch[1].trim());
        if (itemValue) items.push(itemValue);
        consumed++;
      } else if (nextLine.trim() === "") {
        consumed++;
      } else {
        break;
      }
    }
    if (items.length > 0) {
      return { value: items, consumed };
    }
  }
  return { value: parseStringValue(rawValue), consumed: 1 };
}

// src/hooks/learner/transliteration-map.ts
var KOREAN_MAP = {
  // === deep-dive skill ===
  "deep dive": ["\uB525\uB2E4\uC774\uBE0C", "\uB525 \uB2E4\uC774\uBE0C"],
  "deep-dive": ["\uB525\uB2E4\uC774\uBE0C"],
  "trace and interview": ["\uD2B8\uB808\uC774\uC2A4 \uC564 \uC778\uD130\uBDF0"],
  // === deep-pipeline skill ===
  "deep-pipeline": ["\uB525\uD30C\uC774\uD504\uB77C\uC778", "\uB525 \uD30C\uC774\uD504\uB77C\uC778"],
  "deep-pipe": ["\uB525\uD30C\uC774\uD504"]
};
function expandTriggers(triggersLower) {
  const expanded = new Set(triggersLower);
  for (const trigger of triggersLower) {
    const koreanVariants = KOREAN_MAP[trigger];
    if (koreanVariants) {
      for (const variant of koreanVariants) {
        expanded.add(variant);
      }
    }
  }
  return Array.from(expanded);
}

// src/hooks/learner/curator.ts
var import_fs10 = require("fs");
var import_crypto3 = require("crypto");
var import_os5 = require("os");
var import_path9 = require("path");

// src/lib/atomic-write.ts
var fs = __toESM(require("fs/promises"), 1);
var fsSync = __toESM(require("fs"), 1);
var path = __toESM(require("path"), 1);
var crypto = __toESM(require("crypto"), 1);
function ensureDirSync(dir) {
  if (fsSync.existsSync(dir)) {
    return;
  }
  try {
    fsSync.mkdirSync(dir, { recursive: true });
  } catch (err) {
    if (err.code === "EEXIST") {
      return;
    }
    throw err;
  }
}
function shouldRetryRename(error) {
  if (process.platform !== "win32") {
    return false;
  }
  const err = error;
  return err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES";
}
function renameSyncWithRetry(tempPath, filePath, renameImpl, maxAttempts = 10, delayMs = 3) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameImpl(tempPath, filePath);
      return;
    } catch (error) {
      if (!shouldRetryRename(error)) {
        throw error;
      }
      lastError = error;
      if (attempt < maxAttempts - 1) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        } catch {
        }
      }
    }
  }
  if (lastError) {
    throw lastError;
  }
}
function writeAllSync(fd, content, label, position = null) {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf-8") : Buffer.from(content);
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsSync.writeSync(
      fd,
      bytes,
      offset,
      bytes.length - offset,
      position === null ? null : position + offset
    );
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`${label} made no progress`);
    }
    offset += written;
  }
  if (fsSync.fstatSync(fd).size !== bytes.length) {
    throw new Error(`${label} size verification failed`);
  }
}
var MODE_UNSUPPORTED_CODES = /* @__PURE__ */ new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);
function privateModeEnforced(fd) {
  if (process.platform === "win32") return true;
  const before = Number(fsSync.fstatSync(fd).mode) & 511;
  if (before === 384) return true;
  try {
    fsSync.fchmodSync(fd, 384);
  } catch (error) {
    if (MODE_UNSUPPORTED_CODES.has(error.code ?? "")) return false;
    throw error;
  }
  const after = Number(fsSync.fstatSync(fd).mode) & 511;
  if (after === before) return false;
  fsSync.fchmodSync(fd, before);
  return true;
}
function verifyPrivateTempFile(fd, tempPath, label, operations, modeEnforced = true) {
  const fdStats = descriptorStats(fd, operations);
  let pathStats;
  try {
    pathStats = pathnameStats(tempPath, operations);
  } catch {
    throw new Error(`${label} temporary file was replaced before rename`);
  }
  const isWindows = process.platform === "win32";
  const isPrivateRegularSingleLink = (stats) => stats.isFile() && (isWindows ? Number(stats.nlink) <= 1 : Number(stats.nlink) === 1) && (isWindows || !modeEnforced || (Number(stats.mode) & 511) === 384);
  if (!isPrivateRegularSingleLink(fdStats) || !isPrivateRegularSingleLink(pathStats)) {
    throw new Error(
      `${label} temporary file must be a private regular single-link file`
    );
  }
  if (!sameFileIdentity(fileIdentityOf(fdStats), fileIdentityOf(pathStats))) {
    throw new Error(`${label} temporary file was replaced before rename`);
  }
}
function verifyPublishedFile(fd, filePath, label, operations) {
  const fdStats = descriptorStats(fd, operations);
  let pathStats;
  try {
    pathStats = pathnameStats(filePath, operations);
  } catch {
    throw new Error(`${label} target was replaced at publication`);
  }
  if (!pathStats.isFile() || !sameFileIdentity(fileIdentityOf(fdStats), fileIdentityOf(pathStats))) {
    throw new Error(`${label} target was replaced at publication`);
  }
}
function preservePriorTarget(filePath, operations) {
  const backupPath = `${filePath}.rollback.${crypto.randomUUID()}`;
  try {
    const stats = (operations?.lstat ?? fsSync.lstatSync)(filePath);
    const isWindows = process.platform === "win32";
    if (!stats.isFile() || (isWindows ? stats.nlink > 1 : stats.nlink !== 1)) {
      return null;
    }
    (operations?.link ?? fsSync.linkSync)(filePath, backupPath);
    return backupPath;
  } catch (error) {
    if (error.code !== "ENOENT") {
      try {
        (operations?.unlink ?? fsSync.unlinkSync)(backupPath);
      } catch {
      }
    }
    return null;
  }
}
function descriptorStats(fd, operations) {
  return operations ? fsSync.fstatSync(fd) : fsSync.fstatSync(fd, { bigint: true });
}
function pathnameStats(filePath, operations) {
  return operations ? operations.lstat(filePath) : fsSync.lstatSync(filePath, { bigint: true });
}
function fileIdentityOf(stats) {
  return { dev: BigInt(stats.dev), ino: BigInt(stats.ino) };
}
function sameFileIdentity(a, b) {
  if (a.ino !== b.ino) return false;
  const isWindows = process.platform === "win32";
  if (isWindows && (a.dev === 0n || b.dev === 0n)) {
    return true;
  }
  return a.dev === b.dev;
}
function currentFileIdentity(filePath, operations) {
  try {
    return fileIdentityOf(pathnameStats(filePath, operations));
  } catch {
    return null;
  }
}
function descriptorIdentity(fd, operations) {
  try {
    return fileIdentityOf(descriptorStats(fd, operations));
  } catch {
    return null;
  }
}
function rollbackPriorTarget(filePath, backupPath, expectedIdentity, operations) {
  if (expectedIdentity === null) return;
  const current = currentFileIdentity(filePath, operations);
  if (current === null) return;
  if (expectedIdentity !== null && !sameFileIdentity(current, expectedIdentity)) {
    return;
  }
  try {
    if (backupPath === null) {
      (operations?.unlink ?? fsSync.unlinkSync)(filePath);
    } else {
      (operations?.rename ?? fsSync.renameSync)(backupPath, filePath);
    }
  } catch {
  }
}
function removeBackup(backupPath, operations) {
  if (backupPath === null) return;
  try {
    (operations?.unlink ?? fsSync.unlinkSync)(backupPath);
  } catch {
  }
}
function atomicWriteFileSync(filePath, content, hooks, operations, requirePrivateMode = false) {
  if (operations && (!filePath || path.basename(filePath) !== filePath || filePath === "." || filePath === "..")) throw new RangeError("contained atomic write requires a basename");
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(dir, `.${base}.tmp.${crypto.randomUUID()}`);
  let fd = null;
  let success = false;
  let backupPath = null;
  try {
    if (!operations) ensureDirSync(dir);
    fd = operations ? operations.open(tempPath, fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_WRONLY, 384) : fsSync.openSync(tempPath, "wx", 384);
    const modeEnforced = privateModeEnforced(fd);
    if (requirePrivateMode && !modeEnforced) {
      throw new Error("atomic write target requires a filesystem that enforces 0600 mode");
    }
    writeAllSync(fd, content, "atomic write");
    fsSync.fsyncSync(fd);
    verifyPrivateTempFile(fd, tempPath, "atomic write", operations, modeEnforced);
    backupPath = preservePriorTarget(filePath, operations);
    hooks?.beforeRename?.({ fd, tempPath });
    renameSyncWithRetry(tempPath, filePath, (src, dst) => {
      (operations?.rename ?? fsSync.renameSync)(src, dst);
    });
    let publishedIdentity = null;
    try {
      verifyPublishedFile(fd, filePath, "atomic write", operations);
      publishedIdentity = descriptorIdentity(fd, operations);
      hooks?.afterRename?.();
      verifyPublishedFile(fd, filePath, "atomic write", operations);
    } catch (error) {
      rollbackPriorTarget(
        filePath,
        backupPath,
        publishedIdentity,
        operations
      );
      throw error;
    }
    fsSync.closeSync(fd);
    fd = null;
    success = true;
    removeBackup(backupPath, operations);
    try {
      if (operations) {
        operations.sync();
      } else {
        const dirFd = fsSync.openSync(dir, "r");
        try {
          fsSync.fsyncSync(dirFd);
        } finally {
          fsSync.closeSync(dirFd);
        }
      }
    } catch {
    }
  } finally {
    if (fd !== null) {
      try {
        fsSync.closeSync(fd);
      } catch {
      }
    }
    if (!success) {
      try {
        (operations?.unlink ?? fsSync.unlinkSync)(tempPath);
      } catch {
      }
      removeBackup(backupPath, operations);
    }
  }
}
function atomicWriteJsonSync(filePath, data, hooks, operations, requirePrivateMode = false) {
  const jsonContent = JSON.stringify(data, null, 2);
  atomicWriteFileSync(filePath, jsonContent, hooks, operations, requirePrivateMode);
}
var ATOMIC_BATCH_MAX_CONTENT_BYTES = 1024 * 1024;

// src/lib/file-lock.ts
var import_fs8 = require("fs");
var import_child_process3 = require("child_process");
var path3 = __toESM(require("path"), 1);

// src/platform/index.ts
var path2 = __toESM(require("path"), 1);
var import_fs7 = require("fs");

// src/platform/process-utils.ts
var import_child_process2 = require("child_process");
var import_fs6 = require("fs");
var import_util = require("util");
var fsPromises = __toESM(require("fs/promises"), 1);
var execFileAsync = (0, import_util.promisify)(import_child_process2.execFile);
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e && typeof e === "object" && "code" in e && e.code === "EPERM") {
      return true;
    }
    return false;
  }
}
function getProcessStartIdentitySync(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = (0, import_fs6.readFileSync)(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen === -1) return null;
      const fields = stat.substring(closeParen + 2).split(" ");
      const startTime = parseInt(fields[19] ?? "", 10);
      return Number.isNaN(startTime) ? null : String(startTime);
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const result = (0, import_child_process2.spawnSync)(
        "ps",
        ["-p", String(pid), "-o", "lstart="],
        { encoding: "utf8", timeout: 2e3, windowsHide: true, env: { ...process.env, LC_ALL: "C" } }
      );
      if (result.status !== 0 || !result.stdout) return null;
      const time = new Date(result.stdout.trim()).getTime();
      return Number.isNaN(time) ? null : String(time);
    } catch {
      return null;
    }
  }
  if (process.platform === "win32") {
    try {
      const cmd = `$p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p -and $p.StartTime) { $p.StartTime.ToUniversalTime().Ticks }`;
      const result = (0, import_child_process2.spawnSync)(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", cmd],
        { encoding: "utf8", timeout: 3e3, windowsHide: true }
      );
      if (result.status !== 0 || !result.stdout) return null;
      const ticks = result.stdout.trim().match(/^\d+$/)?.[0];
      return ticks ? `ticks:${ticks}` : null;
    } catch {
      return null;
    }
  }
  return null;
}

// src/platform/index.ts
var PLATFORM = process.platform;

// src/lib/file-lock.ts
var DEFAULT_STALE_LOCK_MS = 3e4;
var DEFAULT_RETRY_DELAY_MS = 50;
var NOT_STALE = { stale: false };
var STALE = { stale: true, judgedPayload: null };
function isLiveProcess(pid) {
  if (!isProcessAlive(pid)) return false;
  if (process.platform === "linux") {
    try {
      const stat = (0, import_fs8.readFileSync)(`/proc/${pid}/stat`, "utf-8");
      const closeParen = stat.lastIndexOf(")");
      const state = closeParen >= 0 ? stat.charAt(closeParen + 2) : "";
      if (state === "Z" || state === "X") return false;
    } catch {
    }
  }
  return true;
}
var ownStartIdentity = null;
function recordsStartIdentity() {
  return process.platform !== "win32";
}
var ownNamespace = null;
function ownPidNamespace() {
  if (process.platform !== "linux") return null;
  if (ownNamespace === null || ownNamespace.pid !== process.pid) {
    let ns = null;
    try {
      ns = (0, import_fs8.readlinkSync)("/proc/self/ns/pid");
    } catch {
    }
    ownNamespace = { pid: process.pid, ns };
  }
  return ownNamespace.ns;
}
function ownProcessStartIdentity() {
  if (!recordsStartIdentity()) return null;
  if (ownStartIdentity === null || ownStartIdentity.pid !== process.pid) {
    ownStartIdentity = { pid: process.pid, identity: getProcessStartIdentitySync(process.pid) };
  }
  return ownStartIdentity.identity;
}
function isReusedPid(pid, recordedStart, recordedNs) {
  if (recordedStart === null) return false;
  if (process.platform === "linux") {
    const ownNs = ownPidNamespace();
    if (ownNs === null || recordedNs !== ownNs) return false;
  } else if (recordedNs !== null) {
    return false;
  }
  const current = getProcessStartIdentitySync(pid);
  return current !== null && current !== recordedStart;
}
function hasLiveProcessWithToken(token) {
  let entries;
  try {
    entries = (0, import_fs8.readdirSync)("/proc");
  } catch {
    return false;
  }
  const needle = `OMC_FLEET_GH_TOKEN=${token}`;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || !isLiveProcess(pid)) continue;
    try {
      const env = (0, import_fs8.readFileSync)(`/proc/${pid}/environ`, "utf-8");
      if (env.split("\0").includes(needle)) return true;
    } catch {
    }
  }
  return false;
}
function ticksOf(identity) {
  return identity ? /^ticks:(\d+)$/.exec(identity)?.[1] ?? null : null;
}
function hasLiveWindowsDescendant(parentPid, lifetime) {
  try {
    const filters = [`$_.ProcessId -ne ${parentPid}`];
    if (lifetime?.afterTicks) {
      filters.push(`$_.CreationDate -ne $null -and ([DateTime]$_.CreationDate).ToUniversalTime().Ticks -ge ${lifetime.afterTicks}`);
    }
    if (lifetime?.beforeTicks) {
      filters.push(`$_.CreationDate -ne $null -and ([DateTime]$_.CreationDate).ToUniversalTime().Ticks -lt ${lifetime.beforeTicks}`);
    }
    const cmd = `$ErrorActionPreference = 'Stop'; $c = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid}" -ErrorAction Stop | Where-Object { ${filters.join(" -and ")} }); if ($c.Count -gt 0) { 'yes' } else { 'no' }`;
    const result = (0, import_child_process3.spawnSync)("powershell", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
      encoding: "utf8",
      timeout: 3e3,
      windowsHide: true
    });
    return !(result.status === 0 && (result.stdout ?? "").trim() === "no" && (result.stderr ?? "").trim() === "");
  } catch {
    return true;
  }
}
function hasLiveRelatedProcess(pidFiles, incompleteGraceMs) {
  if (!pidFiles) return false;
  for (const pidFile of pidFiles) {
    try {
      const raw = (0, import_fs8.readFileSync)(pidFile, "utf-8").trim();
      let pid = null;
      let start = null;
      let token = null;
      let wrapperPid = null;
      let wrapperStart = null;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && parsed.cleanupPending === false) continue;
        if (parsed && typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          pid = parsed.pid;
          if (typeof parsed.start === "string" && parsed.start.length > 0) start = parsed.start;
          if (typeof parsed.token === "string" && parsed.token.length > 0) token = parsed.token;
        }
        if (parsed && typeof parsed.wrapperPid === "number" && Number.isInteger(parsed.wrapperPid) && parsed.wrapperPid > 0) {
          wrapperPid = parsed.wrapperPid;
          if (typeof parsed.wrapperStart === "string" && parsed.wrapperStart.length > 0) wrapperStart = parsed.wrapperStart;
        }
      } catch {
      }
      if (wrapperPid !== null) {
        if (isLiveProcess(wrapperPid)) {
          if (wrapperStart === null) return true;
          const currentWrapper = getProcessStartIdentitySync(wrapperPid);
          if (currentWrapper === null || currentWrapper === wrapperStart) return true;
        }
      }
      if (pid !== null) {
        let identityMismatch = false;
        let replacementStart = null;
        if (isLiveProcess(pid)) {
          if (start === null) return true;
          const current = getProcessStartIdentitySync(pid);
          if (current === null || current === start) return true;
          identityMismatch = true;
          replacementStart = current;
        }
        if (token !== null && hasLiveProcessWithToken(token)) return true;
        if (process.platform === "win32" && hasLiveWindowsDescendant(pid, {
          afterTicks: ticksOf(start),
          beforeTicks: identityMismatch ? ticksOf(replacementStart) : null
        })) return true;
        continue;
      }
      if (token !== null && hasLiveProcessWithToken(token)) return true;
      const ageMs = Date.now() - (0, import_fs8.statSync)(pidFile).mtimeMs;
      if (ageMs < incompleteGraceMs) return true;
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        continue;
      }
      return true;
    }
  }
  return false;
}
function isLockStale(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles) {
  try {
    const stat = (0, import_fs8.statSync)(lockPath);
    if (!stat.isFile()) return STALE;
    const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
    if (ageMs < staleLockMs) return NOT_STALE;
    let raw = null;
    let ownerPid = null;
    let ownerStart = null;
    let ownerNs = null;
    try {
      raw = readRegularFile(lockPath);
      const payload = JSON.parse(raw);
      if (payload && typeof payload.pid === "number" && payload.pid > 0) ownerPid = payload.pid;
      if (recordsStartIdentity() && payload && typeof payload.start === "string" && payload.start.length > 0) ownerStart = payload.start;
      if (payload && typeof payload.ns === "string" && payload.ns.length > 0) ownerNs = payload.ns;
    } catch {
    }
    if (ownerPid !== null) {
      const live = isLiveProcess(ownerPid);
      if (live && !isReusedPid(ownerPid, ownerStart, ownerNs)) return NOT_STALE;
      if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) return NOT_STALE;
      return { stale: true, judgedPayload: raw };
    }
    if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) return NOT_STALE;
    return ageMs >= incompleteGraceMs ? { stale: true, judgedPayload: raw } : NOT_STALE;
  } catch {
    return NOT_STALE;
  }
}
function unlinkStaleLock(lockPath) {
  try {
    (0, import_fs8.unlinkSync)(lockPath);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? err.code : void 0;
    const readOnly = code === "EROFS" || (code === "EACCES" || code === "EPERM") && process.platform !== "win32";
    if (readOnly) throw err;
  }
}
function unlinkIfUnchanged(lockPath, judgedPayload) {
  let current;
  try {
    current = readRegularFile(lockPath);
  } catch (err) {
    return err !== null && typeof err === "object" && "code" in err && err.code === "ENOENT";
  }
  if (current !== judgedPayload) return false;
  unlinkStaleLock(lockPath);
  return true;
}
function lockPathFor(filePath) {
  return filePath + ".lock";
}
function tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles) {
  ensureDirSync(path3.dirname(lockPath));
  if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) return null;
  const createLock = () => {
    const start = ownProcessStartIdentity();
    const ns = ownPidNamespace();
    const fd = (0, import_fs8.openSync)(
      lockPath,
      import_fs8.constants.O_CREAT | import_fs8.constants.O_EXCL | import_fs8.constants.O_WRONLY,
      384
    );
    try {
      const payload = JSON.stringify({
        pid: process.pid,
        timestamp: Date.now(),
        ...start ? { start } : {},
        ...ns ? { ns } : {}
      });
      (0, import_fs8.writeSync)(fd, payload, null, "utf-8");
    } catch (writeErr) {
      try {
        (0, import_fs8.closeSync)(fd);
      } catch {
      }
      try {
        (0, import_fs8.unlinkSync)(lockPath);
      } catch {
      }
      throw writeErr;
    }
    if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) {
      try {
        (0, import_fs8.closeSync)(fd);
      } catch {
      }
      try {
        (0, import_fs8.unlinkSync)(lockPath);
      } catch {
      }
      return null;
    }
    return { fd, path: lockPath };
  };
  try {
    return createLock();
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") {
      const verdict = isLockStale(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
      if (!verdict.stale) return null;
      if (verdict.judgedPayload !== null) {
        if (!unlinkIfUnchanged(lockPath, verdict.judgedPayload)) return null;
      } else {
        unlinkStaleLock(lockPath);
      }
      try {
        return createLock();
      } catch {
        return null;
      }
    }
    throw err;
  }
}
function acquireFileLockSync(lockPath, opts) {
  const staleLockMs = opts?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const incompleteGraceMs = opts?.incompleteGraceMs ?? staleLockMs;
  const relatedPidFiles = opts?.relatedPidFiles;
  const timeoutMs = opts?.timeoutMs ?? 0;
  const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const handle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
  if (handle || timeoutMs <= 0) return handle;
  const deadline = Date.now() + timeoutMs;
  const sharedBuf = new SharedArrayBuffer(4);
  const sharedArr = new Int32Array(sharedBuf);
  while (Date.now() < deadline) {
    const waitMs = Math.min(retryDelayMs, deadline - Date.now());
    try {
      Atomics.wait(sharedArr, 0, 0, waitMs);
    } catch {
      const waitUntil = Date.now() + waitMs;
      while (Date.now() < waitUntil) {
      }
    }
    const retryHandle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
    if (retryHandle) return retryHandle;
  }
  return null;
}
function releaseFileLockSync(handle) {
  try {
    (0, import_fs8.closeSync)(handle.fd);
  } catch {
  }
  try {
    (0, import_fs8.unlinkSync)(handle.path);
  } catch {
  }
}
function withFileLockSync(lockPath, fn, opts) {
  const handle = acquireFileLockSync(lockPath, opts);
  if (!handle) {
    throw new Error(`Failed to acquire file lock: ${lockPath}`);
  }
  try {
    return fn();
  } finally {
    releaseFileLockSync(handle);
  }
}

// src/utils/user-skill-compat.ts
var import_fs9 = require("fs");
var import_path8 = require("path");
var CLAUDE_SKILLS_DIR = (0, import_path8.join)(getClaudeConfigDir(), "skills");
var OMC_LEARNED_DIR = (0, import_path8.join)(CLAUDE_SKILLS_DIR, "omc-learned");

// src/hooks/learner/curator.ts
var DAY_MS = 24 * 60 * 60 * 1e3;
var SESSION_IDS_LIMIT = 64;
function isSkillCuratorEnabled(env = process.env) {
  return env.OMC_SKILL_CURATOR === "1";
}
function skillCuratorPaths() {
  const root = getGlobalOmcStatePath("skill-curator");
  return {
    root,
    usageFile: (0, import_path9.join)(root, "usage.json"),
    ledgerFile: (0, import_path9.join)(root, "ledger.jsonl"),
    stateFile: (0, import_path9.join)(root, "state.json"),
    sessionsFile: (0, import_path9.join)(root, "sessions.json"),
    archiveDir: (0, import_path9.join)(root, "archive"),
    backupsDir: (0, import_path9.join)(root, "backups")
  };
}
function readSkillUsage() {
  let text;
  try {
    text = (0, import_fs10.readFileSync)(skillCuratorPaths().usageFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`skill curator usage file is not a JSON object: ${skillCuratorPaths().usageFile}`);
  }
  return parsed;
}
function writeSkillUsage(usage) {
  const { usageFile } = skillCuratorPaths();
  (0, import_fs10.mkdirSync)((0, import_path9.dirname)(usageFile), { recursive: true });
  atomicWriteJsonSync(usageFile, usage);
}
function updateUsage(change) {
  const { usageFile } = skillCuratorPaths();
  (0, import_fs10.mkdirSync)((0, import_path9.dirname)(usageFile), { recursive: true });
  return withFileLockSync(lockPathFor(usageFile), () => {
    const usage = readSkillUsage();
    const result = change(usage);
    writeSkillUsage(usage);
    return result;
  }, { timeoutMs: 2e3 });
}
function newUsageRecord(now) {
  return {
    injections: 0,
    firstSeen: now,
    lastInjected: null,
    pinned: false,
    locked: false,
    adopted: false,
    state: "active"
  };
}
function liveUsageRecord(record) {
  return record?.state === "archived" ? void 0 : record;
}
function recordSkillUsage(paths, now, sessionId) {
  if (paths.length === 0) return;
  noteObservation(now);
  updateUsage((usage) => {
    for (const path4 of paths) {
      const record = liveUsageRecord(usage[path4]) ?? newUsageRecord(now);
      const sessionIds = record.sessionIds ?? [];
      if (sessionId !== void 0 && sessionIds.includes(sessionId)) {
        record.lastInjected = now;
        record.state = "active";
        usage[path4] = record;
        continue;
      }
      record.injections += 1;
      record.lastInjected = now;
      record.state = "active";
      if (sessionId !== void 0) record.sessionIds = [...sessionIds, sessionId].slice(-SESSION_IDS_LIMIT);
      usage[path4] = record;
    }
  });
}
var CURATION_INTERVAL_MS = 7 * DAY_MS;
var SESSION_IDLE_MS = 2 * 60 * 60 * 1e3;
function readSchedule() {
  try {
    const parsed = JSON.parse((0, import_fs10.readFileSync)(skillCuratorPaths().stateFile, "utf8"));
    return {
      lastRunAt: typeof parsed.lastRunAt === "number" ? parsed.lastRunAt : null,
      sessionStartAt: typeof parsed.sessionStartAt === "number" ? parsed.sessionStartAt : null,
      activityWhileDisabledAt: typeof parsed.activityWhileDisabledAt === "number" ? parsed.activityWhileDisabledAt : null,
      trackingStartedAt: typeof parsed.trackingStartedAt === "number" ? parsed.trackingStartedAt : null
    };
  } catch {
    return { lastRunAt: null, sessionStartAt: null, activityWhileDisabledAt: null, trackingStartedAt: null };
  }
}
function noteActivityWhileDisabled(now) {
  const { stateFile } = skillCuratorPaths();
  (0, import_fs10.mkdirSync)((0, import_path9.dirname)(stateFile), { recursive: true });
  withFileLockSync(lockPathFor(stateFile), () => {
    const schedule = readSchedule();
    if (typeof schedule.activityWhileDisabledAt === "number" && schedule.activityWhileDisabledAt >= now) return;
    writeSchedule({ ...schedule, activityWhileDisabledAt: now });
  }, { timeoutMs: 1e3 });
}
var OBSERVATION_GAP_MS = CURATION_INTERVAL_MS;
function isObservationGap(schedule, now) {
  if (schedule.sessionStartAt === null || now - schedule.sessionStartAt > OBSERVATION_GAP_MS) return true;
  return typeof schedule.activityWhileDisabledAt === "number" && schedule.activityWhileDisabledAt > schedule.sessionStartAt;
}
function noteObservation(now) {
  if (!isSkillCuratorEnabled()) return;
  const schedule = readSchedule();
  const trackingStartedAt = schedule.trackingStartedAt !== null && !isObservationGap(schedule, now) ? schedule.trackingStartedAt : now;
  writeSchedule({ ...schedule, sessionStartAt: now, trackingStartedAt });
}
function writeSchedule(schedule) {
  const { stateFile } = skillCuratorPaths();
  (0, import_fs10.mkdirSync)((0, import_path9.dirname)(stateFile), { recursive: true });
  atomicWriteJsonSync(stateFile, schedule);
}

// src/hooks/learner/matcher.ts
function isStrictFuzzyEnabled() {
  return process.env.OMC_SKILL_STRICT_FUZZY === "1";
}

// src/hooks/learner/bridge.ts
var GLOBAL_SKILLS_DIR2 = getGlobalOmcConfigPath("skills");
var PROJECT_SKILLS_SUBDIR2 = OmcPaths.SKILLS;
var PROJECT_AGENT_SKILLS_SUBDIR2 = (0, import_path10.join)(".agents", "skills");
var SKILL_EXTENSION = ".md";
var SESSION_TTL_MS = 60 * 60 * 1e3;
var MAX_RECURSION_DEPTH = 10;
var LEVENSHTEIN_CACHE_SIZE = 1e3;
var SKILL_CACHE_TTL_MS = 30 * 1e3;
var MAX_CACHE_ENTRIES = 50;
var levenshteinCache = /* @__PURE__ */ new Map();
function getCachedLevenshtein(str1, str2) {
  const key = str1 < str2 ? `${str1}|${str2}` : `${str2}|${str1}`;
  const cached = levenshteinCache.get(key);
  if (cached !== void 0) {
    levenshteinCache.delete(key);
    levenshteinCache.set(key, cached);
    return cached;
  }
  const result = levenshteinDistance(str1, str2);
  if (levenshteinCache.size >= LEVENSHTEIN_CACHE_SIZE) {
    const firstKey = levenshteinCache.keys().next().value;
    if (firstKey) levenshteinCache.delete(firstKey);
  }
  levenshteinCache.set(key, result);
  return result;
}
var skillMetadataCache = null;
function getSkillMetadataCache(projectRoot) {
  if (!skillMetadataCache) {
    skillMetadataCache = /* @__PURE__ */ new Map();
  }
  const cached = skillMetadataCache.get(projectRoot);
  const now = Date.now();
  if (cached && now - cached.timestamp < SKILL_CACHE_TTL_MS) {
    skillMetadataCache.delete(projectRoot);
    skillMetadataCache.set(projectRoot, cached);
    return cached.skills;
  }
  const candidates = findSkillFiles(projectRoot, {
    scope: trustProjectSkills(projectRoot) ? "all" : "user"
  });
  const skills = [];
  for (const candidate of candidates) {
    try {
      const content = (0, import_fs11.readFileSync)(candidate.path, "utf-8");
      const parsed = parseSkillFile(content);
      if (!parsed) continue;
      const triggers = (parsed.metadata.triggers ?? []).map((trigger) => trigger.trim()).filter(Boolean);
      if (triggers.length === 0) continue;
      const name = parsed.metadata.name || (0, import_path10.basename)(candidate.path, SKILL_EXTENSION);
      skills.push({
        path: candidate.path,
        name,
        triggers,
        triggersLower: expandTriggers(triggers.map((t) => t.toLowerCase())),
        matching: parsed.metadata.matching,
        content: parsed.content,
        description: parsed.metadata.description,
        summary: summarizeSkillContent(parsed.content),
        scope: candidate.scope
      });
    } catch {
    }
  }
  if (skillMetadataCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = skillMetadataCache.keys().next().value;
    if (firstKey !== void 0) skillMetadataCache.delete(firstKey);
  }
  skillMetadataCache.set(projectRoot, { skills, timestamp: now });
  return skills;
}
function clearSkillMetadataCache() {
  skillMetadataCache = null;
}
function clearLevenshteinCache() {
  levenshteinCache.clear();
}
function summarizeSkillContent(content) {
  const firstUsefulLine = content.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, "").trim()).find((line) => line && !line.startsWith("---"));
  return (firstUsefulLine || content.replace(/\s+/g, " ").trim()).slice(0, 240);
}
function getStateFilePath(projectRoot) {
  return (0, import_path10.join)(getOmcRoot(projectRoot), "state", "skill-sessions.json");
}
function readSessionState(projectRoot) {
  const stateFile = getStateFilePath(projectRoot);
  try {
    if ((0, import_fs11.existsSync)(stateFile)) {
      const state = JSON.parse((0, import_fs11.readFileSync)(stateFile, "utf-8"));
      const sessions = Object.assign(
        /* @__PURE__ */ Object.create(null),
        state.sessions && typeof state.sessions === "object" && !Array.isArray(state.sessions) ? state.sessions : {}
      );
      return { ...state, sessions };
    }
  } catch {
  }
  return { sessions: /* @__PURE__ */ Object.create(null) };
}
function writeSessionState(projectRoot, state) {
  const stateFile = getStateFilePath(projectRoot);
  try {
    (0, import_fs11.mkdirSync)((0, import_path10.dirname)(stateFile), { recursive: true });
    (0, import_fs11.writeFileSync)(stateFile, JSON.stringify(state, null, 2), "utf-8");
  } catch {
  }
}
function getInjectedSkillPaths(sessionId, projectRoot) {
  const state = readSessionState(projectRoot);
  const session = Object.hasOwn(state.sessions, sessionId) ? state.sessions[sessionId] : void 0;
  if (!session) return [];
  if (Date.now() - session.timestamp > SESSION_TTL_MS) {
    return [];
  }
  return session.injectedPaths;
}
function markSkillsInjected(sessionId, paths, projectRoot) {
  const state = readSessionState(projectRoot);
  const now = Date.now();
  for (const [id, session] of Object.entries(state.sessions)) {
    if (now - session.timestamp > SESSION_TTL_MS) {
      delete state.sessions[id];
    }
  }
  const existing = Object.hasOwn(state.sessions, sessionId) ? state.sessions[sessionId]?.injectedPaths ?? [] : [];
  state.sessions[sessionId] = {
    injectedPaths: [.../* @__PURE__ */ new Set([...existing, ...paths])],
    timestamp: now
  };
  writeSessionState(projectRoot, state);
  const freshPaths = [...new Set(paths)].filter((path4) => !existing.includes(path4));
  if (freshPaths.length > 0) {
    try {
      if (isSkillCuratorEnabled()) recordSkillUsage(freshPaths, now, sessionId);
      else noteActivityWhileDisabled(now);
    } catch {
    }
  }
}
function findSkillFilesRecursive(dir, results, depth = 0) {
  if (!(0, import_fs11.existsSync)(dir)) return;
  if (depth > MAX_RECURSION_DEPTH) return;
  try {
    const entries = (0, import_fs11.readdirSync)(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = (0, import_path10.join)(dir, entry.name);
      if (entry.isDirectory()) {
        findSkillFilesRecursive(fullPath, results, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(SKILL_EXTENSION)) {
        results.push(fullPath);
      }
    }
  } catch {
  }
}
function safeRealpathSync(filePath) {
  try {
    return (0, import_fs11.realpathSync)(filePath);
  } catch {
    return filePath;
  }
}
function isWithinBoundary(realPath, boundary) {
  const normalizedReal = safeRealpathSync(realPath).replace(/\\/g, "/").replace(/\/+/g, "/");
  const normalizedBoundary = safeRealpathSync(boundary).replace(/\\/g, "/").replace(/\/+/g, "/");
  return normalizedReal === normalizedBoundary || normalizedReal.startsWith(normalizedBoundary + "/");
}
function findSkillFiles(projectRoot, options) {
  const candidates = [];
  const seenRealPaths = /* @__PURE__ */ new Set();
  const scope = options?.scope ?? "all";
  if (scope === "project" || scope === "all") {
    const projectSkillDirs = [
      (0, import_path10.join)(projectRoot, PROJECT_SKILLS_SUBDIR2),
      (0, import_path10.join)(projectRoot, PROJECT_AGENT_SKILLS_SUBDIR2)
    ];
    for (const projectSkillsDir of projectSkillDirs) {
      const projectFiles = [];
      findSkillFilesRecursive(projectSkillsDir, projectFiles);
      for (const filePath of projectFiles) {
        const realPath = safeRealpathSync(filePath);
        if (seenRealPaths.has(realPath)) continue;
        if (!isWithinBoundary(realPath, projectSkillsDir)) continue;
        seenRealPaths.add(realPath);
        candidates.push({
          path: filePath,
          realPath,
          scope: "project",
          sourceDir: projectSkillsDir
        });
      }
    }
  }
  if (scope === "user" || scope === "all") {
    const globalSkillsCandidates = getGlobalOmcConfigCandidates("skills");
    const userDirs = [...globalSkillsCandidates, USER_SKILLS_DIR];
    for (const userDir of userDirs) {
      const userFiles = [];
      findSkillFilesRecursive(userDir, userFiles);
      for (const filePath of userFiles) {
        const realPath = safeRealpathSync(filePath);
        if (seenRealPaths.has(realPath)) continue;
        if (!isWithinBoundary(realPath, userDir)) continue;
        seenRealPaths.add(realPath);
        candidates.push({
          path: filePath,
          realPath,
          scope: "user",
          sourceDir: userDir
        });
      }
    }
  }
  return candidates;
}
function parseSkillFile(content) {
  const frontmatterRegex = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;
  const match = stripLeadingUtf8Bom(content).match(frontmatterRegex);
  if (!match) {
    return {
      metadata: {},
      content: content.trim(),
      valid: true,
      errors: []
    };
  }
  const yamlContent = match[1];
  const body = match[2].trim();
  const errors = [];
  try {
    const metadata = parseYamlMetadata(yamlContent);
    return {
      metadata,
      content: body,
      valid: true,
      errors
    };
  } catch (e) {
    return {
      metadata: {},
      content: body,
      valid: false,
      errors: [`YAML parse error: ${e}`]
    };
  }
}
function levenshteinDistance(str1, str2) {
  const m = str1.length;
  const n = str2.length;
  if (m < n) {
    return levenshteinDistance(str2, str1);
  }
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      if (str1[i - 1] === str2[j - 1]) {
        curr[j] = prev[j - 1];
      } else {
        curr[j] = 1 + Math.min(prev[j], curr[j - 1], prev[j - 1]);
      }
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}
function fuzzyMatchTrigger(prompt, trigger) {
  const words = prompt.split(/\s+/).filter((w) => w.length > 0);
  const strict = isStrictFuzzyEnabled();
  for (const word of words) {
    if (word === trigger) return 100;
    const coversTrigger = !strict || word.length >= 4 && word.length * 2 >= trigger.length;
    if (word.includes(trigger) || coversTrigger && trigger.includes(word)) {
      return 80;
    }
  }
  let bestScore = 0;
  for (const word of words) {
    const distance = getCachedLevenshtein(word, trigger);
    const maxLen = Math.max(word.length, trigger.length);
    const similarity = maxLen > 0 ? (maxLen - distance) / maxLen * 100 : 0;
    bestScore = Math.max(bestScore, similarity);
  }
  return Math.round(bestScore);
}
function matchSkillsForInjection(prompt, projectRoot, sessionId, options = {}) {
  const { fuzzyThreshold = 60, maxResults = 5 } = options;
  const promptLower = prompt.toLowerCase();
  const alreadyInjected = new Set(
    getInjectedSkillPaths(sessionId, projectRoot)
  );
  const cachedSkills = getSkillMetadataCache(projectRoot);
  const matches = [];
  for (const skill of cachedSkills) {
    if (alreadyInjected.has(skill.path)) continue;
    const useFuzzy = skill.matching === "fuzzy";
    let totalScore = 0;
    for (const triggerLower of skill.triggersLower) {
      if (promptLower.includes(triggerLower)) {
        totalScore += 10;
        continue;
      }
      if (useFuzzy) {
        const fuzzyScore = fuzzyMatchTrigger(promptLower, triggerLower);
        if (fuzzyScore >= fuzzyThreshold) {
          totalScore += Math.round(fuzzyScore / 10);
        }
      }
    }
    if (totalScore > 0) {
      matches.push({
        path: skill.path,
        name: skill.name,
        content: skill.content,
        description: skill.description,
        summary: skill.summary,
        score: totalScore,
        scope: skill.scope,
        triggers: skill.triggers,
        matching: skill.matching
      });
    }
  }
  matches.sort((a, b) => b.score - a.score);
  return matches.slice(0, maxResults);
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  GLOBAL_SKILLS_DIR,
  PROJECT_AGENT_SKILLS_SUBDIR,
  PROJECT_SKILLS_SUBDIR,
  SKILL_EXTENSION,
  USER_SKILLS_DIR,
  clearLevenshteinCache,
  clearSkillMetadataCache,
  findSkillFiles,
  getInjectedSkillPaths,
  markSkillsInjected,
  matchSkillsForInjection,
  parseSkillFile
});
