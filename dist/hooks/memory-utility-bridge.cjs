const __importMetaUrl = require('url').pathToFileURL(__filename).href;
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __export = (target2, all) => {
  for (var name in all)
    __defProp(target2, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target2) => (target2 = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target2, "default", { value: mod, enumerable: true }) : target2,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// scripts/lib/secret-command.cjs
var require_secret_command = __commonJS({
  "scripts/lib/secret-command.cjs"(exports2, module2) {
    "use strict";
    var { spawnSync: spawnSync3 } = require("node:child_process");
    var MAX_OUTPUT_BYTES = 1024 * 1024;
    function runSecretCommand2(argv, timeoutMs, env) {
      const run = spawnSync3(argv[0], argv.slice(1), {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        env
      });
      return {
        ok: !run.error && run.status === 0,
        stdout: run.stdout ?? "",
        status: run.status,
        signal: run.signal,
        timedOut: run.error?.code === "ETIMEDOUT"
      };
    }
    function parseValue(rest) {
      const quote = rest[0];
      if ((quote === '"' || quote === "'") && rest.length >= 2 && rest.endsWith(quote)) {
        return rest.slice(1, -1);
      }
      if (quote === '"' || quote === "'") {
        const close = rest.indexOf(quote, 1);
        if (close > 0 && /^\s+#/.test(rest.slice(close + 1))) {
          return rest.slice(1, close);
        }
      }
      return rest.replace(/\s+#.*$/, "").trim();
    }
    function readEnvLines(text) {
      const values = {};
      for (const raw of String(text ?? "").split(/\r?\n/)) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#")) continue;
        const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
        if (!match) continue;
        const value = parseValue(match[2]);
        if (value.trim() === "") continue;
        values[match[1]] = value;
      }
      return values;
    }
    module2.exports = { MAX_OUTPUT_BYTES, readEnvLines, runSecretCommand: runSecretCommand2 };
  }
});

// src/hooks/memory-utility/bridge.ts
var bridge_exports = {};
__export(bridge_exports, {
  recordOwnerCorrectionEvent: () => recordOwnerCorrectionEvent,
  recordPostToolEvent: () => recordPostToolEvent
});
module.exports = __toCommonJS(bridge_exports);

// src/lib/memory-utility/observations.ts
var import_crypto2 = require("crypto");
var import_fs2 = require("fs");
var import_path3 = require("path");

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
function resolveSessionStateAnchor(directory, env = process.env) {
  return (env.OMC_STATE_DIR ? getGitTopLevel(directory) : getWorktreeRoot(directory)) ?? directory;
}
function validatePath(inputPath) {
  if (inputPath.includes("..")) {
    throw new Error(`Invalid path: path traversal not allowed (${inputPath})`);
  }
  if (inputPath.startsWith("~") || (0, import_path2.isAbsolute)(inputPath)) {
    throw new Error(`Invalid path: absolute paths not allowed (${inputPath})`);
  }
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
function resolveOmcPath(relativePath, worktreeRoot) {
  validatePath(relativePath);
  const omcDir = getOmcRoot(worktreeRoot);
  const fullPath = (0, import_path2.normalize)((0, import_path2.resolve)(omcDir, relativePath));
  const relativeToOmc = (0, import_path2.relative)(omcDir, fullPath);
  if (relativeToOmc.startsWith("..") || relativeToOmc.startsWith(import_path2.sep + "..")) {
    throw new Error(`Path escapes omc boundary: ${relativePath}`);
  }
  return fullPath;
}
function getWorktreeProjectMemoryPath(worktreeRoot) {
  if (worktreeRoot && !getGitTopLevel(worktreeRoot) && !findWorkspaceRoot(worktreeRoot)) {
    const realRoot = canonicalizeExistingPath(worktreeRoot) ?? (0, import_path2.resolve)(worktreeRoot);
    const hash = (0, import_crypto.createHash)("sha256").update(realRoot).digest("hex").slice(0, 16);
    const name = (0, import_path2.basename)(realRoot).replace(/[^a-zA-Z0-9_-]/g, "_") || "root";
    return (0, import_path2.join)(getOmcRoot(worktreeRoot), "project-memory", `${name}-${hash}.json`);
  }
  return (0, import_path2.join)(getOmcRoot(worktreeRoot), "project-memory.json");
}
var SESSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
function validateSessionId(sessionId) {
  if (!sessionId) {
    throw new Error("Session ID cannot be empty");
  }
  if (sessionId.includes("..") || sessionId.includes("/") || sessionId.includes("\\")) {
    throw new Error(`Invalid session ID: path traversal not allowed (${sessionId})`);
  }
  if (!SESSION_ID_REGEX.test(sessionId)) {
    throw new Error(`Invalid session ID: must be alphanumeric with hyphens/underscores, max 256 chars (${sessionId})`);
  }
}
function resolveSessionStatePaths(stateName, sessionId, worktreeRoot, opts) {
  const normalizedName = stateName.endsWith("-state") ? stateName : `${stateName}-state`;
  const fileName = opts?.fileName ?? `${normalizedName}.json`;
  if ((opts?.fileName !== void 0 || opts?.omcRoot !== void 0) && (fileName.trim() !== fileName || !/^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(fileName))) {
    throw new Error(`Invalid session state filename: ${fileName}`);
  }
  if (opts?.omcRoot !== void 0 && opts.omcRoot.trim() === "") {
    throw new Error("Invalid omcRoot: must be a non-empty path");
  }
  const anchor = opts?.omcRoot === void 0 && worktreeRoot ? resolveSessionStateAnchor(worktreeRoot) : void 0;
  const resolveFor = (relativePath) => {
    if (opts?.omcRoot === void 0) return resolveOmcPath(relativePath, anchor);
    const root = (0, import_path2.resolve)(opts.omcRoot);
    const fullPath = (0, import_path2.resolve)(root, relativePath);
    const rel = (0, import_path2.relative)(root, fullPath);
    if (rel.startsWith("..") || (0, import_path2.isAbsolute)(rel)) throw new Error(`Path escapes omc boundary: ${relativePath}`);
    return fullPath;
  };
  const legacy = resolveFor(`state/${fileName}`);
  if (!sessionId) {
    return {
      sessionScoped: "",
      legacy,
      effectiveRead: legacy,
      effectiveWrite: legacy
    };
  }
  let resolvedSessionId = sessionId;
  if (opts?.hashInvalidSessionId) {
    try {
      validateSessionId(resolvedSessionId);
    } catch {
      resolvedSessionId = (0, import_crypto.createHash)("sha256").update(String(resolvedSessionId)).digest("hex");
    }
  } else {
    validateSessionId(resolvedSessionId);
  }
  const sessionScoped = resolveFor(`state/sessions/${resolvedSessionId}/${fileName}`);
  const effectiveRead = (0, import_fs.existsSync)(sessionScoped) ? sessionScoped : legacy;
  return {
    sessionScoped,
    legacy,
    effectiveRead,
    effectiveWrite: sessionScoped
  };
}
function callerVisibleTrustedRootLabel(trustedRoot) {
  const label = (0, import_path2.basename)(trustedRoot);
  return label.length > 0 ? label : "current repository";
}
function attachCanonicalWorkingDirectoryRoots(target2, providedRoot, trustedRoot) {
  canonicalWorkingDirectoryRoots.set(target2, { providedRoot, trustedRoot });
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

// src/lib/memory-utility/types.ts
var OBSERVATION_SCHEMA = "memory_utility_observation_v0";
var PROJECTION_SCHEMA = "memory_utility_projection_v0";
var REDUCER_VERSION = "memory_utility_reducer_v0";
var UTILITY_LABELS = ["helpful", "harmful", "neutral", "unknown"];
var UTILITY_EVIDENCE = [
  "owner_correction",
  "deterministic_effect"
];

// src/lib/memory-utility/observations.ts
function utilityEnabled(env = process.env) {
  return env.OMC_MEMORY_UTILITY === "1";
}
function utilityDir(root) {
  return (0, import_path3.join)(getOmcRoot(root), "memory", "utility");
}
function observationsPath(root) {
  return (0, import_path3.join)(utilityDir(root), "observations.jsonl");
}
function observationId(parts) {
  return (0, import_crypto2.createHash)("sha256").update(JSON.stringify(parts)).digest("hex");
}
function isUtilityObservation(value) {
  if (typeof value !== "object" || value === null) return false;
  const row = value;
  if (row.schema !== OBSERVATION_SCHEMA) return false;
  if (typeof row.observation_id !== "string" || row.observation_id === "") return false;
  if (typeof row.created_at !== "string") return false;
  if (!UTILITY_LABELS.includes(row.label)) return false;
  if (!UTILITY_EVIDENCE.includes(row.evidence)) return false;
  const memoryIds = row.memory_ids;
  if (!Array.isArray(memoryIds)) return false;
  const ids = memoryIds;
  if (!ids.every((id) => typeof id === "string" && id !== "")) return false;
  if (row.scope === "item") return ids.length === 1;
  return row.scope === "set" && ids.length > 0;
}
function appendObservation(root, observation) {
  (0, import_fs2.mkdirSync)(utilityDir(root), { recursive: true });
  (0, import_fs2.appendFileSync)(observationsPath(root), `${JSON.stringify(observation)}
`, { mode: 384 });
}
function readObservations(root) {
  const path4 = observationsPath(root);
  if (!(0, import_fs2.existsSync)(path4)) return [];
  const rows = [];
  for (const line of (0, import_fs2.readFileSync)(path4, "utf-8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line);
      if (isUtilityObservation(parsed)) rows.push(parsed);
    } catch {
    }
  }
  return rows;
}

// src/hooks/rules-injector/finder.ts
var import_fs3 = require("fs");
var import_path6 = require("path");

// src/utils/paths.ts
var import_path5 = require("path");
var import_os3 = require("os");

// src/utils/cache-occupancy.ts
var FOREIGN_RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1e3;
var RENEW_INTERVAL_MS = 24 * 60 * 60 * 1e3;

// src/utils/plugin-cache-validation.ts
var import_path4 = require("path");
var PLUGIN_ROOT_REQUIREMENTS = [(0, import_path4.join)("hooks", "hooks.json"), (0, import_path4.join)("scripts", "run.cjs"), "scripts"];

// src/utils/paths.ts
function getStateDir() {
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA || (0, import_path5.join)((0, import_os3.homedir)(), "AppData", "Local");
  }
  return process.env.XDG_STATE_HOME || (0, import_path5.join)((0, import_os3.homedir)(), ".local", "state");
}
function prefersXdgOmcDirs() {
  return process.platform !== "win32" && process.platform !== "darwin";
}
function getUserHomeDir() {
  if (process.platform === "win32") {
    return process.env.USERPROFILE || process.env.HOME || (0, import_os3.homedir)();
  }
  return process.env.HOME || (0, import_os3.homedir)();
}
function getLegacyOmcDir() {
  return (0, import_path5.join)(getUserHomeDir(), ".omc");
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
function getGlobalOmcStatePath(...segments) {
  return (0, import_path5.join)(getGlobalOmcStateRoot(), ...segments);
}
var OCCUPIED_CODES = new Set(
  process.platform === "win32" ? ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "EPERM", "EACCES"] : ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR"]
);
var STALE_THRESHOLD_MS = 10 * 60 * 1e3;

// src/hooks/rules-injector/constants.ts
function getRulesInjectorStoragePath() {
  return getGlobalOmcStatePath("rules-injector");
}
var RULES_INJECTOR_STORAGE = getRulesInjectorStoragePath();
var PROJECT_MARKERS = [
  ".git",
  "pyproject.toml",
  "package.json",
  "Cargo.toml",
  "go.mod",
  ".venv"
];
var PROJECT_RULE_SUBDIRS = [
  [".github", "instructions"],
  [".cursor", "rules"],
  [".claude", "rules"]
];
var CONTENT_RULE_PROJECT_SUBDIRS = [
  ...PROJECT_RULE_SUBDIRS,
  [".omc", "rules"]
];

// src/hooks/rules-injector/finder.ts
function walkStart(startPath) {
  const absolute = (0, import_path6.resolve)(startPath);
  try {
    const stat = (0, import_fs3.statSync)(absolute);
    return stat.isDirectory() ? absolute : (0, import_path6.dirname)(absolute);
  } catch {
    return (0, import_path6.dirname)(absolute);
  }
}
function findProjectRoot(startPath) {
  let current = walkStart(startPath);
  while (true) {
    for (const marker of PROJECT_MARKERS) {
      const markerPath = (0, import_path6.join)(current, marker);
      if ((0, import_fs3.existsSync)(markerPath)) {
        return current;
      }
    }
    const parent = (0, import_path6.dirname)(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

// src/hooks/project-memory/root.ts
function resolveProjectMemoryRoot(cwd) {
  if (getGitTopLevel(cwd) || findWorkspaceRoot(cwd)) return cwd;
  return findProjectRoot(cwd) ?? cwd;
}
function resolveAnchoredProjectMemoryRoot(cwd) {
  return resolveProjectMemoryRoot(resolveSessionStateAnchor(cwd));
}
function resolveMemoryUtilityRoot(cwd) {
  return getGitTopLevel(cwd) ?? resolveProjectMemoryRoot(cwd);
}

// src/hooks/memory-utility/record.ts
var import_fs10 = require("fs");
var import_path12 = require("path");

// src/lib/atomic-write.ts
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
var import_fs5 = require("fs");
var import_child_process3 = require("child_process");
var path2 = __toESM(require("path"), 1);

// src/platform/process-utils.ts
var import_child_process2 = require("child_process");
var import_fs4 = require("fs");
var import_util = require("util");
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
      const stat = (0, import_fs4.readFileSync)(`/proc/${pid}/stat`, "utf8");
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
      const stat = (0, import_fs5.readFileSync)(`/proc/${pid}/stat`, "utf-8");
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
      ns = (0, import_fs5.readlinkSync)("/proc/self/ns/pid");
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
    entries = (0, import_fs5.readdirSync)("/proc");
  } catch {
    return false;
  }
  const needle = `OMC_FLEET_GH_TOKEN=${token}`;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || !isLiveProcess(pid)) continue;
    try {
      const env = (0, import_fs5.readFileSync)(`/proc/${pid}/environ`, "utf-8");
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
      const raw = (0, import_fs5.readFileSync)(pidFile, "utf-8").trim();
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
      const ageMs = Date.now() - (0, import_fs5.statSync)(pidFile).mtimeMs;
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
    const stat = (0, import_fs5.statSync)(lockPath);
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
    (0, import_fs5.unlinkSync)(lockPath);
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
function tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles) {
  ensureDirSync(path2.dirname(lockPath));
  if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) return null;
  const createLock = () => {
    const start = ownProcessStartIdentity();
    const ns = ownPidNamespace();
    const fd = (0, import_fs5.openSync)(
      lockPath,
      import_fs5.constants.O_CREAT | import_fs5.constants.O_EXCL | import_fs5.constants.O_WRONLY,
      384
    );
    try {
      const payload = JSON.stringify({
        pid: process.pid,
        timestamp: Date.now(),
        ...start ? { start } : {},
        ...ns ? { ns } : {}
      });
      (0, import_fs5.writeSync)(fd, payload, null, "utf-8");
    } catch (writeErr) {
      try {
        (0, import_fs5.closeSync)(fd);
      } catch {
      }
      try {
        (0, import_fs5.unlinkSync)(lockPath);
      } catch {
      }
      throw writeErr;
    }
    if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) {
      try {
        (0, import_fs5.closeSync)(fd);
      } catch {
      }
      try {
        (0, import_fs5.unlinkSync)(lockPath);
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
    (0, import_fs5.closeSync)(handle.fd);
  } catch {
  }
  try {
    (0, import_fs5.unlinkSync)(handle.path);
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
function sleep(ms) {
  return new Promise((resolve7) => setTimeout(resolve7, ms));
}
async function acquireFileLock(lockPath, opts) {
  const staleLockMs = opts?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const incompleteGraceMs = opts?.incompleteGraceMs ?? staleLockMs;
  const relatedPidFiles = opts?.relatedPidFiles;
  const timeoutMs = opts?.timeoutMs ?? 0;
  const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const handle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
  if (handle || timeoutMs <= 0) return handle;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(retryDelayMs, deadline - Date.now()));
    const retryHandle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
    if (retryHandle) return retryHandle;
  }
  return null;
}
function releaseFileLock(handle) {
  releaseFileLockSync(handle);
}
async function withFileLock(lockPath, fn, opts) {
  const handle = await acquireFileLock(lockPath, opts);
  if (!handle) {
    throw new Error(`Failed to acquire file lock: ${lockPath}`);
  }
  try {
    return await fn();
  } finally {
    releaseFileLock(handle);
  }
}

// src/lib/memory-utility/projection.ts
var import_path7 = require("path");

// src/lib/memory-utility/reducer.ts
var import_crypto3 = require("crypto");
var TIER = {
  owner_correction: { strength: 0.8, confidence: 0.9 },
  deterministic_effect: { strength: 0.5, confidence: 0.6 }
};
var ATTENUATE_UTILITY = -0.5;
var ATTENUATE_CONFIDENCE = 0.6;
var FACTOR_WEIGHT = 0.5;
var FACTOR_MIN = 0.5;
var FACTOR_MAX = 1.5;
function reducerIdentity() {
  return (0, import_crypto3.createHash)("sha256").update(JSON.stringify({
    version: REDUCER_VERSION,
    tiers: TIER,
    order: UTILITY_EVIDENCE,
    attenuate: [ATTENUATE_UTILITY, ATTENUATE_CONFIDENCE],
    factor: [FACTOR_WEIGHT, FACTOR_MIN, FACTOR_MAX]
  })).digest("hex");
}
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
function payloadKey(row) {
  return JSON.stringify([row.scope, [...row.memory_ids].sort(), row.label, row.evidence]);
}
function subjectOf(row) {
  if (row.scope === "item") return { key: `item:${row.memory_ids[0]}`, kind: "item" };
  return { key: `set:${JSON.stringify([...row.memory_ids].sort())}`, kind: "set" };
}
function isDirectional(label) {
  return label === "helpful" || label === "harmful";
}
function summarize(key, kind, rows) {
  const tier = UTILITY_EVIDENCE.find((evidence) => rows.some((row) => row.evidence === evidence));
  if (tier === void 0) throw new Error(`Subject ${key} has no observation rows.`);
  const top = rows.filter((row) => row.evidence === tier);
  const weaker = rows.filter((row) => row.evidence !== tier);
  const directional = top.filter((row) => isDirectional(row.label));
  const directions = new Set(directional.map((row) => row.label));
  const topUnknown = top.some((row) => row.label === "unknown");
  const weakerDirectional = weaker.some((row) => isDirectional(row.label));
  const latest = tier === "owner_correction" ? directional[directional.length - 1]?.label : void 0;
  let label;
  let review = false;
  if (latest !== void 0) {
    label = latest;
  } else if (directions.size > 1 || topUnknown && directions.size === 1) {
    label = "unknown";
    review = true;
  } else if (topUnknown) {
    label = "unknown";
    review = weakerDirectional;
  } else if (directions.size === 1) {
    label = [...directions][0];
  } else {
    label = "neutral";
  }
  const sign = label === "helpful" ? 1 : label === "harmful" ? -1 : 0;
  const utility = clamp(sign * TIER[tier].strength, -1, 1);
  const confidence = TIER[tier].confidence;
  return {
    key,
    kind,
    memory_ids: [...new Set(rows.flatMap((row) => row.memory_ids))].sort(),
    label,
    utility,
    confidence,
    evidence: tier,
    support: rows.length,
    attenuated: utility <= ATTENUATE_UTILITY && confidence >= ATTENUATE_CONFIDENCE,
    review_required: review
  };
}
function reduceObservations(observations) {
  const payloads = /* @__PURE__ */ new Map();
  const admitted = /* @__PURE__ */ new Map();
  const conflicted = /* @__PURE__ */ new Set();
  for (const row of observations) {
    const payload = payloadKey(row);
    const seen = payloads.get(row.observation_id);
    if (seen === void 0) {
      payloads.set(row.observation_id, payload);
      admitted.set(row.observation_id, row);
    } else if (seen !== payload) {
      conflicted.add(row.observation_id);
    }
  }
  for (const id of conflicted) admitted.delete(id);
  const groups = /* @__PURE__ */ new Map();
  for (const row of admitted.values()) {
    const subject = subjectOf(row);
    const group = groups.get(subject.key) ?? { kind: subject.kind, rows: [] };
    group.rows.push(row);
    groups.set(subject.key, group);
  }
  const subjects = [...groups.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, group]) => summarize(key, group.kind, group.rows));
  return {
    schema: PROJECTION_SCHEMA,
    reducer_identity: reducerIdentity(),
    review_required: conflicted.size > 0 || subjects.some((subject) => subject.review_required),
    subjects
  };
}

// src/lib/memory-utility/projection.ts
function projectionPath(root) {
  return (0, import_path7.join)(utilityDir(root), "projection.json");
}
function rebuildProjection(root) {
  return withFileLockSync(`${projectionPath(root)}.lock`, () => {
    const projection = reduceObservations(readObservations(root));
    atomicWriteJsonSync(projectionPath(root), projection);
    return projection;
  }, { timeoutMs: 2e3 });
}

// src/hooks/memory-capture/transcript.ts
var MAX_READ_BYTES = 8 * 1024 * 1024;
var HOST_TAGS = [
  "system-reminder",
  "recalled-memory",
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
  "local-command-stderr",
  "task-notification",
  "teammate-message",
  "pasted_content",
  "bash-input",
  "bash-stdout",
  "bash-stderr",
  "local-command-caveat"
];
var HOST_BLOCK = new RegExp(`<(${HOST_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?</\\1\\b[^>]*>`, "g");
var HOST_OPEN_TO_END = new RegExp(`<(${HOST_TAGS.join("|")})\\b[^>]*>[\\s\\S]*$`);
var NOT_USER_PREFIXES = [
  "Base directory for this skill:",
  "Caveat:",
  "[Request interrupted",
  "This session is being continued from a previous conversation",
  "<side-sessions-event>",
  "<ci-monitor-event>",
  "<scheduled-task",
  "<cross-session-message",
  "Another Claude session sent a message:",
  "Stop hook feedback:",
  "<channel"
];
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n");
}
function userRawText(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!entry || entry.type !== "user" || entry.isMeta === true) return null;
  return textOf(entry.message?.content);
}
function userWordsOf(raw) {
  const words = raw.replace(HOST_BLOCK, "").replace(HOST_OPEN_TO_END, "").trim();
  if (words === "") return null;
  if (NOT_USER_PREFIXES.some((prefix) => words.startsWith(prefix))) return null;
  if (words.includes("[Pasted text") || /untrusted data/i.test(words)) return null;
  return words;
}
function userWords(line) {
  const raw = userRawText(line);
  return raw === null ? null : userWordsOf(raw);
}

// scripts/lib/jev-mask.mjs
var LOCAL_NAMES = ["has\u0142o", "klucz", "sekret", "passwort", "kennwort", "contrase\xF1a"];
var BASE_LETTERS = { "\u0142": "l", "\xF1": "n" };
var ENGLISH_KEYWORDS = String.raw`KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?`;
var localNames = (escapes) => {
  const marks = escapes ? String.raw`(?:[\u0300-\u036f]|\\+u03[0-6][0-9a-fA-F])*` : String.raw`[\u0300-\u036f]*`;
  const code = (letter2) => letter2.codePointAt(0).toString(16).padStart(4, "0");
  const letter = (ch) => {
    const base = BASE_LETTERS[ch];
    if (!base) return ch;
    const escaped = escapes ? String.raw`|\\+u(?:${code(ch)}|${code(ch.toUpperCase())})` : "";
    return `(?:${ch}${escaped}|${base}${marks})`;
  };
  return LOCAL_NAMES.map((name) => [...name.normalize("NFC")].map(letter).join("")).join("|");
};
var WORD = String.raw`[^\s"'&;|)]`;
var AFTER_QUOTE = String.raw`(?<=["'])`;
var QUOTED_WORD = String.raw`[^\s"']+`;
var VALUE_WORD = String.raw`(?:${AFTER_QUOTE}${QUOTED_WORD}|${WORD}+)`;
var KEYWORD = String.raw`${ENGLISH_KEYWORDS}|${localNames(false)}|\\u[0-9a-fA-F]{4}`;
var NEXT_KEY = String.raw`(?:(?!${KEYWORD})${WORD})*(?:${KEYWORD})${WORD}*(?!${WORD})(?:(?<=[:=]\\*)|(?:\\*["']|\s)+[:=])`;
var KEYWORD_ASSIGNMENT = new RegExp(String.raw`(\b(?=[A-Za-z0-9_]*(?:${ENGLISH_KEYWORDS}))[A-Za-z0-9_]+\b["'\]]*\s*[=:]\s*(?:\\*["'])?)(?:${AFTER_QUOTE}(?:(bearer|basic)[ \t]+)?${QUOTED_WORD}|(?:(bearer|basic)[ \t]+)?${WORD}+)(?:(?:(?<=[:=])|[ \t]+[:=])[ \t]*(?:\\*["'])?(?!${NEXT_KEY})${VALUE_WORD})?`, "gi");
var WS_CODES = String.raw`000[9a-dA-D]|0020|00[aA]0|1680|200[0-9aA]|202[89fF]|205[fF]|3000|[fF][eE][fF][fF]`;
var WS = String.raw`(?:\s|\\+(?:[ntrf]|u(?:${WS_CODES})))`;
var VALUE = String.raw`(?:[^\s"'&;|,}\\]|\\+(?![\\"']))+`;
var QUOTED_VALUE = String.raw`(?:[^\s"'\\]|\\+(?![\\"']))+`;
var FIELD_VALUE = String.raw`(?:${AFTER_QUOTE}${QUOTED_VALUE}|${VALUE})`;
var NEXT_FIELD = String.raw`(?:(?:\\*["'])?${WS}*[:=]|(?<=[^=][:=]))${WS}*(?:\\*["'])?(?!(?=(?<word>${VALUE}))\k<word>(?:(?<=[:=])|(?:\\*["']|${WS})*[:=]))${VALUE}`;
var NAMED_VALUE = new RegExp(String.raw`((?:api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|token|secret|${localNames(true)})(?:\\*["'])?${WS}*[:=]${WS}*(?:\\*["'])?(?:(?:bearer|basic)[ \t]+)?)${FIELD_VALUE}(?:${NEXT_FIELD})?`, "gi");
var SPLIT_KEYWORD = String.raw`(?=[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?))[A-Za-z0-9_]+`;
var SPLIT_NAME = new RegExp(String.raw`(?:^|[^\p{L}\p{N}_])(?=${SPLIT_KEYWORD}\b["'\]]*[^\S\n]*[:=])${SPLIT_KEYWORD}\b["'\]]*[^\S\n]*[:=](?![^\S\n]*(?:(?!\\+$)[^\s"'&;|)]|\\*["'][^\S\n]*\S))`, "iu");
var KEY_ESCAPE = String.raw`\\+u(?!(?:${WS_CODES}))[0-9a-fA-F]{4}`;
var KEY_CHAR = String.raw`[^\s\x00-\x2c\x2e\x2f\x3a-\x40\x5b-\x5e\x60\x7b-\x7f]`;
var KEY_CHAR_AT = new RegExp(KEY_CHAR);
var KEY_ESCAPE_AT = new RegExp(KEY_ESCAPE, "y");
var KEY_SEPARATOR_AT = new RegExp(String.raw`(?:\\*["'])?${WS}*[:=]${WS}*(?:\\*["'])?`, "y");
var WS_ESCAPE_END = new RegExp(String.raw`\\+(?:[ntrf]|u(?:${WS_CODES}))$`);
var WS_ESCAPE_AT = new RegExp(String.raw`\\+(?:[ntrf]|u(?:${WS_CODES}))`, "y");
var FIELD_VALUE_AT = new RegExp(FIELD_VALUE, "y");
var QUOTE_DEPTHS = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((depth) => String.raw`(?<!\\)(?:\\{${2 << depth}})*\\{${(1 << depth) - 1}}"`);
var stringBody = (delim) => String.raw`(?:(?!${delim})[^\n])`;
var AFTER_CLOSE = String.raw`(?=[\s,}\])&;|"'\\]|$)`;
var PAIR_SEPARATOR = new RegExp(String.raw`^${WS}*,${WS}*$`);
var pairValue = (d) => {
  const nextField = String.raw`,${WS}*${d}${stringBody(d)}*${d}${WS}*:`;
  const objectEnd = String.raw`[}\]](?:(?<=${d}[}\]])|(?=(?:${WS}*[}\]])?${WS}*(?:,${WS}*(?:["{\[\\]|$)|$)))`;
  return String.raw`${d}${stringBody(d)}*${d}${AFTER_CLOSE}|${d}(?:${stringBody(d)}*?(?=${nextField}|\n|$)|${stringBody(d)}*${d}[^\n]*?(?=${nextField}|${objectEnd}|\n|$))|[^,{}\[\]\s"\\]+`;
};
var PAIR_FORMS = QUOTE_DEPTHS.map((d) => new RegExp(String.raw`${d}(${stringBody(d)}*)${d}${WS}*:${WS}*(${pairValue(d)})`, "g"));
var SECRET_PAIR_NAME = new RegExp(String.raw`${ENGLISH_KEYWORDS}|${localNames(false)}|^securestring$`, "i");

// scripts/lib/onepassword.mjs
var import_secret_command = __toESM(require_secret_command(), 1);

// scripts/lib/secret-store.mjs
var NONCE_TTL_MS = 10 * 6e4;
var MAX_VALUE_BYTES = 64 * 1024;

// scripts/lib/secret-audit.mjs
var import_node_module = require("node:module");
var require2 = (0, import_node_module.createRequire)(__importMetaUrl);
var Database = null;
var loadError = "unknown error";
try {
  const loaded = require2("better-sqlite3");
  const candidate = typeof loaded === "function" ? loaded : loaded?.default;
  if (typeof candidate !== "function") throw new Error("better-sqlite3 did not export a Database constructor");
  Database = candidate;
} catch (error) {
  loadError = error instanceof Error ? error.message : String(error);
}

// src/hooks/memory-recall/gate.ts
var PAST_QUESTION = new RegExp("(?<!\\p{L})(ostatnio|wcze\u015Bniej|pami\u0119tasz|jak ustalili\u015Bmy|dlaczego wybrali\u015Bmy|last time|we decided|remember)(?!\\p{L})", "iu");
var SYSTEM_PREFIXES = ["<task-notification", "<scheduled-task", "<cross-session-message", "Another Claude session sent a message:"];
var MIN_PROMPT_CHARS = 12;
function userPromptWords(prompt) {
  const text = prompt.trim();
  if (text.startsWith("/")) return null;
  if ([...text].length < MIN_PROMPT_CHARS) return null;
  if (SYSTEM_PREFIXES.some((prefix) => text.startsWith(prefix))) return null;
  return userWords(JSON.stringify({ type: "user", message: { content: text } }));
}
var QUOTED_SECRET_VALUE = String.raw`"(?:[^"\\]|\\[\s\S]?)*(?:"|$)|'(?:[^'\\]|\\[\s\S]?)*(?:'|$)`;
var SECRET_VALUE = `(?:${QUOTED_SECRET_VALUE}|\\S+)`;
var SECRET_ASSIGNMENT = new RegExp(`[A-Za-z0-9_.-]{0,64}(?:key|token|secret|passw(?:or)?d|pwd)["']?\\s*[=:]\\s*${SECRET_VALUE}`, "gi");
var SECRET_OPTION = new RegExp(`(--?(?:passw(?:or)?d|pwd|token|secret|api-?key))(?:\\s*=\\s*|\\s+)(${SECRET_VALUE})`, "gi");

// src/hooks/memory-recall/state.ts
var import_fs6 = require("fs");
function emptyState() {
  return { turn: 0, injected: {}, freeInjected: {}, seen: {}, seenReady: false, judgeTimeouts: 0, judgeOffUntil: 0, hintTimes: [] };
}
function statePaths(root, sessionId) {
  return resolveSessionStatePaths("memory-recall", sessionId, root, { fileName: "memory-recall.json" });
}
function readState(root, sessionId) {
  const path4 = statePaths(root, sessionId).effectiveRead;
  if (!(0, import_fs6.existsSync)(path4)) return emptyState();
  try {
    const parsed = JSON.parse((0, import_fs6.readFileSync)(path4, "utf-8"));
    return { ...emptyState(), ...parsed };
  } catch {
    return emptyState();
  }
}

// src/hooks/project-memory/storage.ts
var import_promises = __toESM(require("fs/promises"), 1);
var import_path9 = __toESM(require("path"), 1);

// src/hooks/project-memory/constants.ts
var CACHE_EXPIRY_MS = 24 * 60 * 60 * 1e3;

// src/hooks/project-memory/storage.ts
var import_fs7 = require("fs");

// src/features/memory-publish/drainer.ts
var import_node_url = require("node:url");
var here = (0, import_node_url.fileURLToPath)(__importMetaUrl);

// scripts/lib/off-record-gate.mjs
var import_node_fs2 = require("node:fs");
var import_node_path = require("node:path");

// scripts/lib/state-lock.mjs
var import_module = require("module");
var require3 = (0, import_module.createRequire)(__importMetaUrl);
var SQLITE_NATIVE_BINDING = "better_sqlite3.node";
var SQLITE_NATIVE_BINDING_REMEDIATION = "Run `npm rebuild better-sqlite3` in the OMC plugin directory, then restart Claude Code.";
var Database2 = null;
var sqliteBindingLoadError = null;
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function nativeBindingDiagnostic(detail) {
  const normalizedDetail = detail?.split(/\r?\n/, 1)[0].replace(/\s+/g, " ").trim().slice(0, 240);
  const suffix = normalizedDetail ? ` Loader error: ${normalizedDetail}` : "";
  return `better-sqlite3 native binding (${SQLITE_NATIVE_BINDING}) is unavailable. State mutation is using the file-lock fallback. ${SQLITE_NATIVE_BINDING_REMEDIATION}${suffix}`;
}
try {
  const loaded = require3("better-sqlite3");
  const candidate = typeof loaded === "function" ? loaded : loaded?.default;
  if (typeof candidate !== "function") throw new Error("better-sqlite3 did not export a Database constructor");
  Database2 = candidate;
} catch (error) {
  sqliteBindingLoadError = nativeBindingDiagnostic(errorMessage(error));
}

// scripts/lib/off-record-gate.mjs
function offRecordSwitchOn(env = process.env) {
  return String(env.OMC_OFF_RECORD ?? "").trim() === "1";
}
function markerName(sessionId) {
  return String(sessionId ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
}
function jevLogDirOf(env) {
  const home = env.OS === "Windows_NT" ? env.USERPROFILE || env.HOME : env.HOME;
  return env.OMC_JEV_LOG_DIR || (home ? (0, import_node_path.join)(home, ".omc", "state", "jev") : void 0);
}
function offRecordMarkerPath(sessionId, env = process.env) {
  if (!sessionId) return void 0;
  const logDir = jevLogDirOf(env);
  return logDir ? (0, import_node_path.join)(logDir, "off-record", markerName(sessionId)) : void 0;
}
function markerStandsSync(path4) {
  try {
    (0, import_node_fs2.lstatSync)(path4);
    return true;
  } catch (error) {
    if (error?.code !== "ENOENT") return true;
  }
  for (let dir = (0, import_node_path.dirname)(path4); ; dir = (0, import_node_path.dirname)(dir)) {
    try {
      return !(0, import_node_fs2.statSync)(dir).isDirectory();
    } catch (error) {
      if (error?.code !== "ENOENT") return true;
    }
    if ((0, import_node_path.dirname)(dir) === dir) return false;
  }
}
function offRecordMarkedSync(sessionId, env = process.env) {
  if (!offRecordSwitchOn(env)) return false;
  const path4 = offRecordMarkerPath(sessionId, env);
  return path4 !== void 0 && markerStandsSync(path4);
}

// scripts/lib/public-boundary.mjs
var import_path8 = require("path");
var import_url2 = require("url");

// scripts/lib/public-safe-text.mjs
var CATEGORY_CREDENTIAL = "credential";
var CATEGORY_CREDENTIAL_WORD = "credential_word";
var CATEGORY_CREDENTIAL_LABEL = "credential_label";
var CATEGORY_LOCAL_PATH = "local_path";
var CATEGORY_REMOTE_LOCATION = "remote_location";
var LOCAL_ROOTS = "Users|home|Volumes|private|tmp|var|etc|opt|srv|mnt|root|data|workspace|workspaces";
var TOKEN_RUN = String.raw`[^\s\x60'"<>]`;
var LABEL = "(?:Bearer|token|password|secret)";
var HTTP_STATUS_EXCLUSION = String.raw`(?!(?:Bearer|token)\s+[1-5][0-9]{2}(?![A-Za-z0-9._~+/=-]))`;
var CONNECTOR = String.raw`(?:\s*[,;-]|\s+(?:set\s+to|is|are|was|were|set|to|of|with)\b|\s)\s*`;
var SHAPE_VALUE_TOKEN = String.raw`(?=[A-Za-z0-9._~+/=-]*[0-9+/=])[A-Za-z0-9._~+/-][A-Za-z0-9._~+/=-]*`;
var OPAQUE_VALUE_RUN = "[A-Za-z]{16,}";
var QUOTED_SECRET_VALUE2 = String.raw`["'][^"'\s]+["']`;
var BACKTICK_SECRET_VALUE = String.raw`\x60(?![^\x60\s]*\$\{)[^\x60\s]+\x60`;
var ASSIGNED_QUOTED_VALUE = String.raw`(?:${QUOTED_SECRET_VALUE2}|${BACKTICK_SECRET_VALUE})`;
var VALUE_RUN = String.raw`[^\s\x60'"<>(){}\[\];,]`;
var UNQUOTED_RUN = String.raw`(?<run>[^\s\x60'"<>(){}\[\];,=]${VALUE_RUN}*)`;
var ASSIGNMENT = String.raw`(?::=|[=:])`;
var VALUE_END = String.raw`(?!${VALUE_RUN})(?!\()`;
var IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
var MEMBER_CHAIN = /^[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\?\.|!\.|::|\.)(?:[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+))+$/;
var MEMBER_SEPARATOR = /\?\.|!\.|::|\./;
var NAME_DIGIT_MEMBER = /^[A-Za-z_$]*[0-9][A-Za-z_$]*$/;
var MEMBER_MAX_LENGTH = 40;
var LEADING_OPERATOR = /^(?:!!|[&*!$])/;
var CLOSING_STAR = /\*\.?$/;
function isCodeValue(run, next) {
  if (next === "(") return true;
  if (/^(?:[0-9]{1,5}(?:[|%*]+[0-9]{1,5})*[|%*]*|\$[0-9]+|%[a-zA-Z])$/.test(run)) return true;
  let rest = run;
  const prefix = [];
  for (let found = LEADING_OPERATOR.exec(rest); found !== null; found = LEADING_OPERATOR.exec(rest)) {
    prefix.push(found[0]);
    rest = rest.slice(found[0].length);
  }
  if (prefix[prefix.length - 1] === "*" && rest.startsWith(".")) rest = rest.slice(1);
  for (; ; ) {
    if (rest.endsWith("*.")) rest = rest.slice(0, -2);
    else if (/[!?*]$/.test(rest) || next === ">" && rest.endsWith("-")) rest = rest.slice(0, -1);
    else break;
  }
  if (rest === "") return true;
  const reference = prefix.some((operator) => operator === "&" || operator === "*" && !CLOSING_STAR.test(run));
  if (MEMBER_CHAIN.test(rest)) return isCodeChain(rest, reference);
  if (IDENT.test(rest)) {
    if (!/[0-9]/.test(rest)) return true;
    return reference || prefix.includes("!!");
  }
  return !/[0-9!@#%^&*+/=]/.test(rest);
}
function isCodeChain(rest, reference) {
  const members = rest.split(MEMBER_SEPARATOR);
  if (members.some((member) => member.length > MEMBER_MAX_LENGTH)) return false;
  if (/^[0-9]+$/.test(members[members.length - 1])) return reference;
  return members.every((member) => !/[0-9]/.test(member) || NAME_DIGIT_MEMBER.test(member));
}
function isUnquotedValue(match) {
  return !isCodeValue(match.groups.run, match.input.charAt(match.index + match[0].length));
}
function isBacktickValue(tick) {
  if (tick.length < 7 || !/[0-9]/.test(tick) || /^[A-Z0-9]*_[A-Z0-9_]*$/.test(tick)) return false;
  return !(MEMBER_CHAIN.test(tick) && isCodeChain(tick, false));
}
var URL_USERINFO = String.raw`(?<![a-z0-9+.-])(?:(?:(?<=\w)[a-z][a-z0-9]*|[0-9][a-z0-9]*)?[+.-]+(?:[0-9][a-z0-9]*[+.-]+)*)?\b[a-z][a-z0-9+.-]*://[^/\s:@\x60'"<>]+:[^/\s@\x60'"<>]+@[^\s\x60'"<>]*`;
var PROVIDER_TOKEN = String.raw`\bgh[pousr]_[a-z0-9]{16,}\b|\bgithub_pat_[a-z0-9_]{20,}|\b(?:akia|asia)[a-z0-9]{16}\b|\bxox[baprs]-[a-z0-9-]{10,}|\baiza[a-z0-9_-]{20,}|\b(?:sk|rk)_(?:live|test)_[a-z0-9]{12,}|\bsk-(?:proj|svcacct|admin)-[a-z0-9_-]{20,}|\bsk-ant-[a-z0-9_-]{20,}|\bnpm_[a-z0-9]{20,}|\bpypi-[a-z0-9_-]{20,}|\beyj[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\b|\bglpat-[a-z0-9_-]{20,}|\bhf_[a-z0-9]{30,}|\bsg\.(?=[a-z0-9_-]*[0-9])[a-z0-9_-]{20,}\.[a-z0-9_-]{30,}`;
var SECRET_LIKE = new RegExp(
  String.raw`(?:\bbearer\s+[a-z0-9._~+/=-]{16,}|${URL_USERINFO}|` + String.raw`(?:(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:access|api|secret)[_-]?key)["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}|` + String.raw`\b(?:ak|sk)["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}|` + String.raw`(?<![a-z0-9_])(?:ak|sk)[-_=:][a-z0-9_=-]{10,}|` + `(?:${PROVIDER_TOKEN})|` + String.raw`(?:password|secret)["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}|` + String.raw`-{3,}\s*BEGIN (?:[A-Z]+ )?PRIVATE KEY[\s\S]*?(?:-{3,}\s*END (?:[A-Z]+ )?PRIVATE KEY-{3,}|$)|` + // A quoted header name is code (`'x-api-key': resolvedProviderKey`): no quote may stand between the name and the colon.
  String.raw`(?<![A-Za-z0-9])x-[a-z0-9-]*(?:key|token|secret)\s*:\s*[a-z]{16,}${VALUE_END}|` + // A camel-case label (`botToken`, `maxToken`) carries a value only when quoted: unquoted it is code (`maxToken: 200000`).
  String.raw`(?:(?<![A-Za-z0-9])token["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}|[A-Za-z0-9]token["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}))`,
  "gi"
);
var SECRET_LIKE_UNQUOTED = new RegExp(
  String.raw`(?:(?:aws[_-]?)?secret[_-]?access[_-]?key|(?:access|api|secret)[_-]?key|\b(?:ak|sk)|(?:password|secret)|(?<![A-Za-z0-9])token)["']?\s*${ASSIGNMENT}\s*${UNQUOTED_RUN}`,
  "gi"
);
var LOCAL_PATH_SURFACE = new RegExp(
  String.raw`(?:(?<![:/A-Za-z0-9])(?:/(?:${LOCAL_ROOTS})/(?:${TOKEN_RUN}+)?|[A-Za-z]:[\\/](?:${TOKEN_RUN}+)?|\\\\[A-Za-z0-9_.-]{2,}\\(?!\\)(?:[A-Za-z0-9_.-]{2}|[A-Za-z]\$)${TOKEN_RUN}*)|(?<=:)/(?:home|Users|root)/(?:${TOKEN_RUN}+)?)`,
  "gi"
);
var MULTI_SLASH_LOCAL_PATH = new RegExp(
  String.raw`(?<![:/A-Za-z0-9])(?:/{2,})(?:${LOCAL_ROOTS})/(?:${TOKEN_RUN}+)?`,
  "gi"
);
var EXPLICIT_LOCAL_PATH = new RegExp(String.raw`(?<![A-Za-z0-9_])(?:file|path):[\\/]+(?:${LOCAL_ROOTS})[\\/]`, "gi");
var REMOTE_LOCATION = /\b(?:https?|file|s3|gs|tos|hdfs):\/\//gi;
var CATEGORIZED_LOCAL_PATH = /(?<![A-Za-z0-9_.-])\/Users\//g;
var HTTP_URL = new RegExp(String.raw`\bhttps?://${TOKEN_RUN}+`, "gi");
var CATEGORIZED_RULES = [
  { pattern: CATEGORIZED_LOCAL_PATH, category: CATEGORY_LOCAL_PATH, reason: "absolute home-directory path", subject: "masked" },
  { pattern: new RegExp(String.raw`\b${HTTP_STATUS_EXCLUSION}${LABEL}${CONNECTOR}(?:${SHAPE_VALUE_TOKEN}|${OPAQUE_VALUE_RUN})`, "gi"), category: CATEGORY_CREDENTIAL_LABEL, reason: "credential label carrying a shaped value" },
  { pattern: new RegExp(String.raw`\b${LABEL}${CONNECTOR}${QUOTED_SECRET_VALUE2}`, "gi"), category: CATEGORY_CREDENTIAL_LABEL, reason: "credential label carrying a quoted value" },
  // A copula before a backtick value names the value when the value is a credential (`isBacktickValue`). Without the
  // copula a backtick is prose (a Markdown cell), which the rule above does not read.
  { pattern: new RegExp(String.raw`\b${LABEL}\s+(?:is\s+set\s+to|is|set\s+to)\s*(?=\x60[^\x60\s]*[0-9])\x60(?![^\x60\s]*\$\{)(?<tick>[^\x60\s]+)\x60`, "gi"), category: CATEGORY_CREDENTIAL_LABEL, reason: "credential label carrying a quoted value", accept: (match) => isBacktickValue(match.groups.tick) },
  { pattern: /\bAuthorization["']?\s*[:=]/gi, category: CATEGORY_CREDENTIAL, reason: "authorization header/assignment shape" },
  { pattern: /[Bb]asic\s+(?=[A-Za-z0-9+/=]*[a-z])(?=[A-Za-z0-9+/=]*[A-Z])[A-Za-z0-9+/=]{16,}/g, category: CATEGORY_CREDENTIAL, reason: "basic-auth credential value" },
  { pattern: new RegExp(String.raw`\b${LABEL}["']?\s*${ASSIGNMENT}\s*${ASSIGNED_QUOTED_VALUE}`, "gi"), category: CATEGORY_CREDENTIAL, reason: "credential-word assignment shape" },
  { pattern: new RegExp(String.raw`\b${LABEL}["']?\s*${ASSIGNMENT}\s*${UNQUOTED_RUN}`, "gi"), category: CATEGORY_CREDENTIAL, reason: "credential-word assignment shape", accept: isUnquotedValue },
  { pattern: /\bBearer\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: "bearer auth scheme word" },
  { pattern: /\bpassword\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: "password word" },
  { pattern: /\bsecret\b/gi, category: CATEGORY_CREDENTIAL_WORD, reason: "secret word" }
];
var SHAPE_RULES = [
  { pattern: SECRET_LIKE, category: CATEGORY_CREDENTIAL, reason: "credential-like value shape" },
  { pattern: SECRET_LIKE_UNQUOTED, category: CATEGORY_CREDENTIAL, reason: "credential-like value shape", accept: isUnquotedValue },
  // An env line (`NAME=value`, optionally after `export`) whose value is a letter run of 16 characters or more.
  // The uppercase name at the start of a line is what makes it env syntax; `const NAME=...` is code. The name must carry a
  // credential word (KEY, TOKEN, SECRET, PASS, PWD, CREDENTIAL): `NODE_ENV=productionenvironment` is configuration.
  { pattern: new RegExp(String.raw`^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL)[A-Z0-9_]*=[A-Za-z]{16,}${VALUE_END}`, "gm"), category: CATEGORY_CREDENTIAL, reason: "credential-like value shape" },
  { pattern: LOCAL_PATH_SURFACE, category: CATEGORY_LOCAL_PATH, reason: "local filesystem path", subject: "masked" },
  { pattern: MULTI_SLASH_LOCAL_PATH, category: CATEGORY_LOCAL_PATH, reason: "local filesystem path", subject: "masked" },
  { pattern: EXPLICIT_LOCAL_PATH, category: CATEGORY_LOCAL_PATH, reason: "file or path: local location", subject: "masked" },
  { pattern: REMOTE_LOCATION, category: CATEGORY_REMOTE_LOCATION, reason: "raw remote location URL" }
];

// scripts/lib/tdd-guard.mjs
var import_node_fs4 = require("node:fs");

// scripts/lib/bash-write-targets.mjs
var import_node_fs3 = require("node:fs");
var import_node_path2 = require("node:path");

// scripts/lib/shell-parse.mjs
var indexOperand = /(?:-?\d+|\$[\p{L}\p{Nd}_:]+)/u.source;
var indexExpression = String.raw`\[[ \t]*${indexOperand}(?:[ \t]*[+*/%-][ \t]*${indexOperand})*[ \t]*\]`;
var targetRoot = /[ \t]*(?:\[[\p{L}\p{Nd}_.+]+(?:\[,*\])?\][ \t]*)*\$(?:[\p{L}\p{Nd}_:]+|\{[^{}\\`]+\})/u.source;
var memberName = /(?:\.[ \t]*\$(?:[\p{L}\p{Nd}_:]+|\{[^{}\\`]+\})|\.[\p{L}\p{Nd}_]+)/u.source;
var target = String.raw`${targetRoot}(?:${memberName}|${indexExpression})*[ \t]*`;
var powerShellAssignment = String.raw`(^|[;(\n{}])(?:${target}(?:,${target})*(?:[+*/%-]|\?\?)?=)+`;
var endsAssignment = new RegExp(`${powerShellAssignment}[ \\t]*$`, "u");

// scripts/lib/shell-wrappers.mjs
var DEV_WRAPPERS = {
  sudo: { val: ["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U", "-r", "-t", "--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--chroot", "--role", "--type", "--other-user", "--command-timeout"], assign: true },
  doas: { val: ["-u", "-C"] },
  env: { val: ["-u", "-C", "-S", "-a", "--unset", "--chdir", "--argv0"], assign: true },
  command: { val: [] },
  builtin: { val: [] },
  busybox: { val: [] },
  exec: { val: ["-a"] },
  nice: { val: ["-n", "--adjustment"] },
  ionice: { val: ["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"] },
  nohup: { val: [] },
  timeout: { val: ["-s", "--signal", "-k", "--kill-after"], skip: 1 },
  stdbuf: { val: ["-i", "-o", "-e", "--input", "--output", "--error"] },
  setsid: { val: [] },
  time: { val: ["-f", "-o", "--format", "--output"] },
  coproc: { val: [] },
  xargs: { val: ["-n", "-I", "-L", "-P", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--delimiter", "--max-chars", "--arg-file", "--process-slot-var"], opt: "lei" }
  // opt: -l, -e and -i (and their long forms) take an attached value only, so the rest of a cluster after them is that value
};
var SCAN = { scan: true, val: [] };
var GIT_WRAPPERS = {
  ...DEV_WRAPPERS,
  xargs: { ...DEV_WRAPPERS.xargs, input: true, replace: true },
  gxargs: { ...DEV_WRAPPERS.xargs, input: true, replace: true },
  gtimeout: DEV_WRAPPERS.timeout,
  gnice: DEV_WRAPPERS.nice,
  env: { ...DEV_WRAPPERS.env, text: ["-S", "--split-string"] },
  sudo: { ...DEV_WRAPPERS.sudo, shell: ["-s", "-i", "--login", "--shell"] },
  chrt: { val: ["-T", "--sched-runtime", "-P", "--sched-period", "-D", "--sched-deadline"], skip: 1 },
  taskset: { val: [], skip: 1 },
  flock: { val: ["-E", "--conflict-exit-code", "-w", "--timeout"], skip: 1, text: ["-c", "--command"] },
  script: { val: ["-E", "--echo", "-I", "--log-in", "-O", "--log-out", "-B", "--log-io", "-T", "--log-timing", "-m", "--logging-format", "-o", "--output-limit"], opt: "t", skip: 1, text: ["-c", "--command"], shellInput: true },
  watch: { val: ["-n", "--interval"], joined: true },
  parallel: { val: [], parallel: true },
  sem: { val: [], parallel: true },
  find: SCAN,
  su: SCAN,
  strace: SCAN,
  ltrace: SCAN,
  unshare: SCAN,
  chroot: SCAN,
  nsenter: SCAN,
  runuser: SCAN,
  pkexec: SCAN,
  "systemd-run": SCAN,
  firejail: SCAN,
  bwrap: SCAN,
  setpriv: SCAN,
  prlimit: SCAN,
  numactl: SCAN,
  fakeroot: SCAN,
  unbuffer: SCAN,
  caffeinate: SCAN,
  arch: SCAN,
  sg: SCAN
};

// scripts/lib/shell-options.mjs
var POSIX_SHELL_OPTIONS = {
  script: "c",
  init: null,
  textRest: false,
  value: "oO",
  valueRest: "",
  readings: [true],
  optionsAfterScript: false,
  scriptLong: ["--command"],
  initLong: [],
  valueLong: ["--rcfile", "--init-file"]
};
var BOTH_FORMS_SHELL_OPTIONS = { ...POSIX_SHELL_OPTIONS, readings: [true, false] };
var CSH_SHELL_OPTIONS = { ...POSIX_SHELL_OPTIONS, value: "", valueRest: "D", readings: [false], valueLong: [] };

// scripts/lib/bash-write-targets.mjs
var WRITE_WRAPPERS = {
  ...DEV_WRAPPERS,
  flock: { val: ["-E", "--conflict-exit-code", "-w", "--timeout", "--wait"], skip: 1, text: ["-c", "--command"] },
  // flock [OPTION] FILE COMMAND, or FILE -c TEXT
  runuser: { val: ["-u", "--user", "-g", "--group", "-G", "--supp-group", "-s", "--shell", "-w", "--whitelist-environment"], skip: 1, text: ["-c", "--command", "--session-command"], anywhere: true, user: ["-u", "--user"] }
  // the user is the first operand, unless -u names it; the last -c TEXT before -- is the command, wherever it stands
};
var DRIVE_PATH = /^[A-Za-z]:[\\/]/;
function isAbsolutePath(p) {
  return p.startsWith("/") || DRIVE_PATH.test(p);
}
function absoluteDir(p) {
  return DRIVE_PATH.test(p) ? winDir(import_node_path2.win32.normalize(p)) : import_node_path2.posix.normalize(p).replace(/\/+$/, "") || "/";
}
function joinDir(from, rel) {
  return DRIVE_PATH.test(from) ? winDir(import_node_path2.win32.join(from, rel)) : import_node_path2.posix.normalize(`${from}/${rel}`).replace(/\/+$/, "") || "/";
}
function winDir(p) {
  return p.length > 3 ? p.replace(/[\\/]+$/, "") : p;
}
var anyPathJudge = {
  lexicalMembers: true,
  begin() {
  },
  locate(raw, _follow, resolve7, cwd) {
    if (raw === "" || raw.includes("\0") || raw.startsWith("~")) return null;
    if (isAbsolutePath(raw)) return absoluteDir(raw);
    if (!resolve7 || typeof cwd !== "string") return null;
    return joinDir(cwd, raw);
  },
  keep: (kind) => kind !== "metadata",
  // a mode, owner, ACL or time change of a file is no write of its content
  unknown: () => null,
  protectedDir: () => false,
  sinkDevice: () => false,
  nested: (what) => ({ what, unread: true }),
  // the claim judge tells a link from a directory for ln -n; lstat, so the link itself is read
  isSymlink: (path4) => {
    try {
      return (0, import_node_fs3.lstatSync)(path4).isSymbolicLink();
    } catch {
      return false;
    }
  }
};

// scripts/lib/tdd-guard.mjs
var SOURCE_EXTENSIONS = /* @__PURE__ */ new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".rb", ".php", ".cs", ".c", ".cc", ".cpp", ".h", ".hpp", ".swift", ".scala"]);
var hardeningJudge = { ...anyPathJudge, keep: () => true };
var claimJudge = {
  ...hardeningJudge,
  namesEntries: true,
  isDirectory: (path4) => {
    try {
      return (0, import_node_fs4.statSync)(path4).isDirectory();
    } catch {
      return false;
    }
  },
  exists: (path4) => {
    try {
      (0, import_node_fs4.statSync)(path4);
      return true;
    } catch {
      return false;
    }
  }
};
var DEFAULT_TDD_RULES = Object.freeze({
  testPaths: ["**/*.test.*", "**/*.spec.*", "**/*_test.go", "**/test_*.py", "**/*_test.py", "**/test/**", "**/tests/**", "**/__tests__/**", "**/spec/**", "**/e2e/**", "**/__mocks__/**", "**/fixtures/**"],
  sourceExt: [...SOURCE_EXTENSIONS],
  ignore: ["**/.omc/**", "**/*.config.*", "**/*.d.ts"]
});
var RULE_FIELDS = new Set(Object.keys(DEFAULT_TDD_RULES));
var DEFAULT_TDD_INSTRUCTIONS = [
  "1. A source change must follow a red run of the failing test for this change: DENY when the test state says no red test run came after the last test edit."
].join("\n") + "\n";

// scripts/lib/public-boundary.mjs
var PUBLIC_BOUNDARY_READ_BYTES = 256 * 1024;
var PUSH_GIT_MAX_BUFFER = 64 * 1024 * 1024;
var PUBLIC_SAFE_TEXT_PATH = (0, import_path8.join)((0, import_path8.dirname)((0, import_url2.fileURLToPath)(__importMetaUrl)), "public-safe-text.mjs");
var BUILTIN_VALUE_OPTIONS = /* @__PURE__ */ new Map([
  ["read", new Set("adinNptu")],
  ["mapfile", new Set("cCdnOsu")],
  ["readarray", new Set("cCdnOsu")]
]);

// scripts/lib/utf8-bom.mjs
function stripLeadingUtf8Bom(content) {
  return content.startsWith("\uFEFF") ? content.slice(1) : content;
}

// src/hooks/project-memory/storage.ts
function getMemoryPath(projectRoot) {
  return getWorktreeProjectMemoryPath(projectRoot);
}
function normalizeProjectMemory(memory) {
  return {
    ...memory,
    customNotes: Array.isArray(memory.customNotes) ? memory.customNotes : [],
    userDirectives: Array.isArray(memory.userDirectives) ? memory.userDirectives : [],
    hotPaths: Array.isArray(memory.hotPaths) ? memory.hotPaths : []
  };
}
function readableMemoryPath(projectRoot) {
  const own = getMemoryPath(projectRoot);
  if ((0, import_fs7.existsSync)(own) || getGitTopLevel(projectRoot) || findWorkspaceRoot(projectRoot)) return own;
  const legacy = import_path9.default.join(getOmcRoot(projectRoot), "project-memory.json");
  return (0, import_fs7.existsSync)(legacy) ? legacy : own;
}
async function loadProjectMemory(projectRoot) {
  const memoryPath = readableMemoryPath(projectRoot);
  let content;
  try {
    content = await import_promises.default.readFile(memoryPath, "utf-8");
  } catch (_error) {
    return null;
  }
  const memory = parseProjectMemory(content);
  if (!memory || memoryPath === getMemoryPath(projectRoot)) return memory;
  return canonicalPath(String(memory.projectRoot)) === canonicalPath(projectRoot) ? memory : null;
}
function parseProjectMemory(content) {
  try {
    const memory = JSON.parse(content);
    if (!memory.version || !memory.projectRoot || !memory.lastScanned) {
      return null;
    }
    return normalizeProjectMemory(memory);
  } catch (_error) {
    return null;
  }
}
function canonicalPath(p) {
  const resolved = import_path9.default.resolve(p);
  try {
    return (0, import_fs7.realpathSync)(resolved);
  } catch {
    return resolved;
  }
}

// src/hooks/wiki/storage.ts
var import_crypto4 = require("crypto");
var import_fs9 = require("fs");
var import_module2 = require("module");
var import_path11 = require("path");

// src/utils/frontmatter.ts
function unquoteYamlScalar(value) {
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  if (value.startsWith("'") && value.endsWith("'"))
    return value.slice(1, -1).replace(/''/g, "'");
  return value;
}
function unescapeYamlString(value) {
  return value.replace(/\\(\\|"|n|r)/g, (_, ch) => {
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    return ch;
  });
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

// src/hooks/wiki/types.ts
var WIKI_SCHEMA_VERSION = 1;

// src/hooks/wiki/history.ts
var import_fs8 = require("fs");
var import_path10 = require("path");
var HISTORY_DIR = ".history";
var INDEX_FILE = "index.jsonl";
function unsafePageFilename(filename) {
  return /[\\/]|\.\./.test(filename);
}
function historySlug(filename) {
  if (unsafePageFilename(filename)) throw new Error(`not a page filename: ${filename}`);
  return filename === ".md" ? ".md" : filename.slice(0, -".md".length);
}
function historyDirFor(wikiDir, filename) {
  return (0, import_path10.join)(wikiDir, HISTORY_DIR, historySlug(filename));
}
function readHistoryRows(wikiDir, filename) {
  const indexPath = (0, import_path10.join)(historyDirFor(wikiDir, filename), INDEX_FILE);
  if (!(0, import_fs8.existsSync)(indexPath)) return [];
  return (0, import_fs8.readFileSync)(indexPath, "utf-8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

// src/hooks/wiki/storage.ts
var WIKI_DIR = "wiki";
var INDEX_FILE2 = "index.md";
var LOG_FILE = "log.md";
var ENVIRONMENT_FILE = "environment.md";
var SCHEMA_FILE = "SCHEMA.md";
var RESERVED_FILES = /* @__PURE__ */ new Set([INDEX_FILE2, LOG_FILE, ENVIRONMENT_FILE, SCHEMA_FILE]);
function isSchemaFile(wikiDir, filename) {
  if (filename === SCHEMA_FILE) return true;
  if (filename.toLowerCase() !== SCHEMA_FILE.toLowerCase()) return false;
  return isSameFile((0, import_path11.join)(wikiDir, SCHEMA_FILE), (0, import_path11.join)(wikiDir, filename));
}
function isSameFile(first, second) {
  try {
    const a = (0, import_fs9.statSync)(first);
    const b = (0, import_fs9.statSync)(second);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}
function getWikiDir(root) {
  return (0, import_path11.join)(getOmcRoot(root), WIKI_DIR);
}
function isYamlTrue(value) {
  return value !== void 0 && /^(true|yes|on)$/i.test(value);
}
function parseFrontmatter(raw) {
  const normalized = stripLeadingUtf8Bom(raw).replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return null;
  const yamlBlock = match[1];
  const content = match[2];
  try {
    const fm = parseSimpleYaml(knownFrontmatterLines(yamlBlock));
    const blockLists = readBlockLists(yamlBlock);
    const listValue = (key, value) => blockLists.get(key) ?? parseYamlArray(value);
    const relations = parseRelations(fm.relations);
    const aliases = listValue("aliases", fm.aliases);
    const mergedFrom = listValue("merged_from", fm.merged_from);
    const supersedes = listValue("supersedes", fm.supersedes);
    const conflictWith = listValue("conflict_with", fm.conflict_with);
    const revision = Number(fm.revision);
    const lifecycle = LIFECYCLE_VALUES.find((value) => value === fm.lifecycle);
    const claimed = new Set(KNOWN_FRONTMATTER_KEYS);
    if (relations === null) claimed.delete("relations");
    if (lifecycle === void 0) claimed.delete("lifecycle");
    if (!(Number.isInteger(revision) && revision > 0)) claimed.delete("revision");
    for (const key of ["superseded_by", "valid_from", "valid_until", "lifecycle_at", "lifecycle_reason"]) {
      if (!fm[key]) claimed.delete(key);
    }
    if (supersedes.length === 0) claimed.delete("supersedes");
    if (mergedFrom.length === 0) claimed.delete("merged_from");
    const extra = unknownFrontmatterLines(yamlBlock, claimed);
    const frontmatter = {
      title: String(fm.title || ""),
      tags: listValue("tags", fm.tags),
      created: String(fm.created || (/* @__PURE__ */ new Date()).toISOString()),
      // A page without an updated line was last changed when it was created; no later time is made up for it.
      updated: String(fm.updated || fm.created || (/* @__PURE__ */ new Date()).toISOString()),
      sources: listValue("sources", fm.sources),
      links: listValue("links", fm.links),
      category: fm.category || "reference",
      confidence: fm.confidence || "medium",
      schemaVersion: Number(fm.schemaVersion) || WIKI_SCHEMA_VERSION,
      ...aliases.length > 0 ? { aliases } : {},
      ...relations && relations.length > 0 ? { relations } : {},
      ...mergedFrom.length > 0 ? { merged_from: mergedFrom } : {},
      ...Number.isInteger(revision) && revision > 0 ? { revision } : {},
      ...lifecycle ? { lifecycle } : {},
      ...fm.superseded_by ? { superseded_by: fm.superseded_by } : {},
      ...supersedes.length > 0 ? { supersedes } : {},
      ...fm.valid_from ? { valid_from: fm.valid_from } : {},
      ...fm.valid_until ? { valid_until: fm.valid_until } : {},
      ...fm.lifecycle_at ? { lifecycle_at: fm.lifecycle_at } : {},
      ...fm.lifecycle_reason ? { lifecycle_reason: fm.lifecycle_reason } : {},
      ...isYamlTrue(fm.conflicted) ? { conflicted: true } : {},
      ...conflictWith.length > 0 ? { conflict_with: conflictWith } : {},
      ...isYamlTrue(fm.recall) ? { recall: true } : {},
      ...fm.recall_summary ? { recall_summary: fm.recall_summary } : {},
      ...extra.length > 0 ? { extra } : {}
    };
    return { frontmatter, content };
  } catch {
    return null;
  }
}
var KNOWN_FRONTMATTER_KEYS = /* @__PURE__ */ new Set([
  "title",
  "tags",
  "created",
  "updated",
  "sources",
  "links",
  "category",
  "confidence",
  "schemaVersion",
  "aliases",
  "relations",
  "merged_from",
  "revision",
  "lifecycle",
  "superseded_by",
  "supersedes",
  "valid_from",
  "valid_until",
  "lifecycle_at",
  "lifecycle_reason",
  "conflicted",
  "conflict_with",
  "recall",
  "recall_summary"
]);
var LIFECYCLE_VALUES = ["active", "superseded", "withdrawn"];
function parseRelations(value) {
  if (value === void 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every(isWikiRelation) ? parsed : null;
  } catch {
    return null;
  }
}
function isWikiRelation(value) {
  if (typeof value !== "object" || value === null) return false;
  const record = value;
  return ["rel", "to", "source", "evidence"].every((key) => typeof record[key] === "string");
}
function knownFrontmatterLines(yamlBlock) {
  const lines = [];
  let owner;
  for (const line of yamlBlock.split("\n")) {
    const key = /^([A-Za-z_][\w-]*)\s*:/.exec(line)?.[1];
    if (key !== void 0) {
      owner = key;
      if (KNOWN_FRONTMATTER_KEYS.has(key)) lines.push(line);
    } else if (owner === void 0 || KNOWN_FRONTMATTER_KEYS.has(owner) && owner !== "relations") {
      lines.push(line);
    }
  }
  return lines.join("\n");
}
function unknownFrontmatterLines(yamlBlock, claimed) {
  const lines = [];
  let inUnknownKey = false;
  let blanks = [];
  for (const line of yamlBlock.split("\n")) {
    const key = /^([A-Za-z_][\w-]*)\s*:/.exec(line)?.[1];
    if (key !== void 0) {
      inUnknownKey = !claimed.has(key);
      blanks = [];
    }
    if (!inUnknownKey) continue;
    if (line.trim() === "") {
      blanks.push(line);
    } else {
      lines.push(...blanks, line);
      blanks = [];
    }
  }
  return lines;
}
var BLOCK_LIST_KEYS = /* @__PURE__ */ new Set([
  "tags",
  "sources",
  "links",
  "aliases",
  "supersedes",
  "merged_from",
  "conflict_with"
]);
var BLOCK_LIST_ITEM_LINE = /^[ \t]*-[ \t]+\S/;
function readBlockLists(yamlBlock) {
  const lines = yamlBlock.split("\n");
  const lists = /* @__PURE__ */ new Map();
  for (let start = 0; start < lines.length; start++) {
    const key = /^([A-Za-z_][\w-]*)\s*:/.exec(lines[start])?.[1];
    if (key === void 0 || !BLOCK_LIST_KEYS.has(key)) continue;
    const value = lines[start].slice(lines[start].indexOf(":") + 1).trim();
    const items = value === "" || value.startsWith("#") ? readBlockListItems(lines, start, key) : null;
    if (items) lists.set(key, items);
    else lists.delete(key);
  }
  return lists;
}
function readBlockListItems(lines, start, key) {
  let end = start + 1;
  while (end < lines.length && !/^[A-Za-z_][\w-]*\s*:/.test(lines[end])) end++;
  const itemLines = lines.slice(start + 1, end);
  if (itemLines.some((line) => line.trim() !== "" && (!BLOCK_LIST_ITEM_LINE.test(line) || line.includes(" #")))) return null;
  let doc;
  try {
    const yaml = (0, import_module2.createRequire)(__importMetaUrl)("yaml");
    doc = yaml.parse([lines[start], ...itemLines].join("\n"), { schema: "failsafe" });
  } catch {
    return null;
  }
  const value = typeof doc === "object" && doc !== null ? doc[key] : void 0;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  const texts = value.filter(Boolean);
  return texts.length > 0 ? texts : null;
}
function parseSimpleYaml(yaml) {
  const result = {};
  for (const line of yaml.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = unescapeYamlString(unquoteYamlScalar(value));
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = unquoteYamlScalar(value);
    }
    if (key) result[key] = value;
  }
  return result;
}
function parseYamlArray(value) {
  if (!value) return [];
  const trimmed = value.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return splitFlowSequenceItems(trimmed.slice(1, -1)).map((item) => {
      const scalar = item.trim();
      const unquoted = unquoteYamlScalar(scalar);
      return scalar.startsWith('"') && scalar.endsWith('"') ? unescapeYamlString(unquoted) : unquoted;
    }).filter(Boolean);
  }
  return trimmed ? [trimmed] : [];
}
function safeWikiPath(wikiDir, filename) {
  if (filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    return null;
  }
  const filePath = (0, import_path11.join)(wikiDir, filename);
  const resolved = (0, import_path11.resolve)(filePath);
  if (!resolved.startsWith((0, import_path11.resolve)(wikiDir) + import_path11.sep)) {
    return null;
  }
  return filePath;
}
function readPage(root, filename) {
  const wikiDir = getWikiDir(root);
  if (isSchemaFile(wikiDir, filename)) return null;
  const filePath = safeWikiPath(wikiDir, filename);
  if (!filePath) return null;
  if (!(0, import_fs9.existsSync)(filePath)) return null;
  try {
    const raw = (0, import_fs9.readFileSync)(filePath, "utf-8");
    const parsed = parseFrontmatter(raw);
    if (!parsed) return null;
    return {
      filename,
      frontmatter: parsed.frontmatter,
      content: parsed.content
    };
  } catch {
    return null;
  }
}
var MAX_SLUG_LENGTH = 64;
var TITLE_HASH_LENGTH = 16;
function asciiSlugBase(title) {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
function hashTitle(text) {
  return (0, import_crypto4.createHash)("sha256").update(text).digest("hex").slice(0, TITLE_HASH_LENGTH);
}
function legacyHashTitle(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash << 5) - hash + text.charCodeAt(i) | 0;
  }
  return Math.abs(hash).toString(16).padStart(8, "0");
}
function titleToSlug(title) {
  const base = asciiSlugBase(title);
  if (!base) {
    return `page-${hashTitle(title)}.md`;
  }
  const words = title.replace(new RegExp("(?:[^\\p{L}\\p{M}\\p{N}]\\p{M}*)+", "gu"), "-").replace(/^-|-$/g, "").toLowerCase().normalize("NFC");
  const mixed = /(?![a-z0-9])[\p{L}\p{N}]/u.test(words);
  if (!mixed && base.length <= MAX_SLUG_LENGTH && !RESERVED_FILES.has(`${base}.md`)) {
    return base === "schema" ? `schema-${hashTitle(base)}.md` : `${base}.md`;
  }
  const key = mixed ? words : base;
  const prefix = asciiSlugBase(key).slice(0, MAX_SLUG_LENGTH - TITLE_HASH_LENGTH - 1).replace(/-$/, "");
  return `${prefix || "page"}-${hashTitle(key)}.md`;
}
function legacyFilenames(title) {
  const base = asciiSlugBase(title).slice(0, MAX_SLUG_LENGTH);
  return base ? [`${base}.md`] : [`page-${legacyHashTitle(title)}.md`, ".md"];
}
function findPageFilename(title, getPage) {
  const slug = titleToSlug(title);
  const [legacy] = legacyFilenames(title);
  if (legacy === slug || RESERVED_FILES.has(legacy)) return slug;
  const page = getPage(legacy);
  return page && titleToSlug(page.frontmatter.title) === slug ? legacy : slug;
}
function resolvePageFilename(root, title) {
  return findPageFilename(title, (filename) => readPage(root, filename));
}
function resolvePageReference(root, name, historical = false) {
  if (name.endsWith(".md") && (readPage(root, name) || historical && hasStoredVersions(root, name))) return name;
  return resolvePageFilename(root, name);
}
function hasStoredVersions(root, filename) {
  if (filename.includes("/") || filename.includes("\\") || filename.includes("..")) return false;
  return readHistoryRows(getWikiDir(root), filename).length > 0;
}

// src/hooks/memory-utility/record.ts
var RECALL_TOOL = /(?:^|__)(wiki_read|wiki_query|wiki_claims)$/;
var CORRECTION = new RegExp("nieaktualn\\p{L}*|nieprawd(?:a(?!\\p{L})|ziw\\p{L}*)|outdated|not (?:true|correct|accurate)|is wrong", "iu");
var EDGE = "[^\\p{L}\\p{N}_-]";
var COPULA = "(?:jest|s\u0105|sa|is|are|to|be)";
var QUESTION = new RegExp(`\\?|(?:^|${EDGE})(?:czy|if|whether)(?=$|${EDGE})`, "iu");
function isRecord(value) {
  return typeof value === "object" && value !== null;
}
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function emptyUtilityState() {
  return { turn: 0, recallTurn: 0, failing: [], recalled: [] };
}
function statePaths2(root, sessionId) {
  return resolveSessionStatePaths("memory-utility", sessionId, root, { fileName: "memory-utility.json" });
}
function stringsOf(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
function readUtilityState(root, sessionId) {
  const path4 = statePaths2(root, sessionId).effectiveRead;
  if (!(0, import_fs10.existsSync)(path4)) return emptyUtilityState();
  try {
    const parsed = JSON.parse((0, import_fs10.readFileSync)(path4, "utf-8"));
    return {
      turn: typeof parsed.turn === "number" ? parsed.turn : 0,
      recallTurn: typeof parsed.recallTurn === "number" ? parsed.recallTurn : 0,
      failing: stringsOf(parsed.failing),
      recalled: stringsOf(parsed.recalled)
    };
  } catch {
    return emptyUtilityState();
  }
}
function writeUtilityState(root, sessionId, state) {
  const path4 = statePaths2(root, sessionId).effectiveWrite;
  (0, import_fs10.mkdirSync)((0, import_path12.dirname)(path4), { recursive: true });
  atomicWriteFileSync(path4, JSON.stringify(state));
}
function unique(values) {
  return [...new Set(values)];
}
function commandOf(toolInput) {
  if (!isRecord(toolInput)) return null;
  const command = toolInput.command;
  return typeof command === "string" ? command.trim() : null;
}
function normalizeItemId(id) {
  return id.startsWith("wiki:") ? id.replace(/\.md$/, "") : id;
}
function textPartsOf(responseText) {
  let parsed;
  try {
    parsed = JSON.parse(responseText);
  } catch {
    return [responseText];
  }
  const blocks = Array.isArray(parsed) ? parsed : isRecord(parsed) ? parsed.content : void 0;
  if (!Array.isArray(blocks)) return [responseText];
  return blocks.flatMap((block) => isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []);
}
function claimIdsOf(responseText) {
  return textPartsOf(responseText).flatMap((part) => {
    let parsed;
    try {
      parsed = JSON.parse(part);
    } catch {
      return [];
    }
    const claims = isRecord(parsed) ? parsed.claims : void 0;
    if (!Array.isArray(claims)) return [];
    return claims.flatMap((claim) => isRecord(claim) && typeof claim.matchedClaimId === "string" && claim.matchedClaimId !== "" ? [`claim:${claim.matchedClaimId}`] : []);
  });
}
function queryIdsOf(responseText) {
  const parts = textPartsOf(responseText);
  const ids = parts.flatMap((part) => [...part.matchAll(/\*\*Id:\*\*\s+(\S+)/g)].map((match) => normalizeItemId(match[1])));
  if (ids.length > 0) return unique(ids);
  return parts.flatMap((part) => [...part.matchAll(/\*\*File:\*\*\s+(\S+)\.md\b/g)].map((match) => `wiki:${match[1]}`));
}
function idsOfRecallTool(event, wikiRoot) {
  const name = event.toolName.match(RECALL_TOOL)?.[1];
  if (name === "wiki_read") {
    const input = isRecord(event.toolInput) ? event.toolInput : {};
    if (typeof input.id === "string" && input.id !== "") {
      if (!input.id.startsWith("wiki:")) return [normalizeItemId(input.id)];
      const page = input.id.slice("wiki:".length);
      if (page !== "") return [normalizeItemId(`wiki:${resolvePageReference(wikiRoot, page)}`)];
    }
    if (typeof input.page === "string" && input.page !== "") {
      return [normalizeItemId(`wiki:${resolvePageReference(wikiRoot, input.page)}`)];
    }
    return [];
  }
  if (name === "wiki_claims") return claimIdsOf(event.responseText);
  return queryIdsOf(event.responseText);
}
function recalledSince(recallRoot, sessionId, state) {
  const recall = readState(recallRoot, sessionId);
  const fresh = [...Object.entries(recall.injected), ...Object.entries(recall.freeInjected)].filter(([, record]) => record.turn > state.recallTurn).map(([id]) => id);
  state.recallTurn = Math.max(state.recallTurn, recall.turn);
  return unique(fresh);
}
async function watchedCommands(recallRoot) {
  const memory = await loadProjectMemory(recallRoot);
  return [memory?.build.testCommand, memory?.build.lintCommand].flatMap((value) => value?.trim() ? [value.trim()] : []);
}
function rebuildCopy(root) {
  try {
    rebuildProjection(root);
  } catch {
  }
}
async function recordPostTool(root, recallRoot, event) {
  const command = event.toolName === "Bash" ? commandOf(event.toolInput) : null;
  const paths = statePaths2(root, event.sessionId);
  (0, import_fs10.mkdirSync)((0, import_path12.dirname)(paths.effectiveWrite), { recursive: true });
  return withFileLock(`${paths.effectiveWrite}.lock`, async () => {
    const watched = command ? await watchedCommands(recallRoot) : [];
    const state = readUtilityState(root, event.sessionId);
    state.turn += 1;
    const fresh = recalledSince(recallRoot, event.sessionId, state);
    if (state.failing.length > 0) {
      const fromTool = RECALL_TOOL.test(event.toolName) ? idsOfRecallTool(event, root) : [];
      state.recalled = unique([...state.recalled, ...fresh, ...fromTool]);
    }
    if (command !== null && watched.includes(command) && event.bashOutcome !== "inconclusive") {
      if (event.bashOutcome === "failed") {
        if (!state.failing.includes(command)) state.failing.push(command);
      } else if (state.failing.includes(command)) {
        state.failing = state.failing.filter((failing) => failing !== command);
        if (state.recalled.length > 0) {
          const memoryIds = [...state.recalled].sort();
          appendObservation(root, {
            schema: OBSERVATION_SCHEMA,
            observation_id: observationId([event.sessionId, state.turn, memoryIds, "pass"]),
            scope: "set",
            memory_ids: memoryIds,
            label: "helpful",
            evidence: "deterministic_effect",
            created_at: (/* @__PURE__ */ new Date()).toISOString()
          });
          state.recalled = [];
          rebuildCopy(root);
        }
      }
    }
    if (state.failing.length === 0) state.recalled = [];
    writeUtilityState(root, event.sessionId, state);
  }, { timeoutMs: 2e3 });
}
function namesItem(prompt, id) {
  const named = new RegExp(`(?:^|${EDGE})${escapeRegExp(id)}(?=$|${EDGE})`, "iu");
  const slugSubject = id.startsWith("wiki:") ? new RegExp(`^\\s*(?:(?:strona|wiki|notatka)\\s+)?${escapeRegExp(id.slice("wiki:".length))}(?:\\s+${COPULA})?\\s+(?:${CORRECTION.source})`, "iu") : null;
  return prompt.split(/(?<=[.!?;\n])/).some((sentence) => !QUESTION.test(sentence) && (named.test(sentence) && CORRECTION.test(sentence) || (slugSubject?.test(sentence) ?? false)));
}
function recordOwnerCorrection(root, recallRoot, input) {
  const words = userPromptWords(input.prompt);
  if (words === null || !CORRECTION.test(words)) return;
  const recall = readState(recallRoot, input.sessionId);
  const injectedIds = unique([...Object.keys(recall.injected), ...Object.keys(recall.freeInjected)]);
  const named = injectedIds.filter((id) => namesItem(words, id));
  for (const id of named) {
    appendObservation(root, {
      schema: OBSERVATION_SCHEMA,
      observation_id: observationId([input.sessionId, recall.turn, id, "correction"]),
      scope: "item",
      memory_ids: [id],
      label: "harmful",
      evidence: "owner_correction",
      created_at: (/* @__PURE__ */ new Date()).toISOString()
    });
  }
  if (named.length > 0) rebuildCopy(root);
}

// src/hooks/memory-utility/bridge.ts
async function recordPostToolEvent(input) {
  if (!utilityEnabled() || offRecordMarkedSync(input.sessionId)) return;
  try {
    const { cwd, ...event } = input;
    await recordPostTool(resolveMemoryUtilityRoot(cwd), resolveAnchoredProjectMemoryRoot(cwd), event);
  } catch {
  }
}
function recordOwnerCorrectionEvent(input) {
  if (!utilityEnabled() || offRecordMarkedSync(input.sessionId)) return;
  try {
    recordOwnerCorrection(resolveMemoryUtilityRoot(input.cwd), resolveAnchoredProjectMemoryRoot(input.cwd), { sessionId: input.sessionId, prompt: input.prompt });
  } catch {
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  recordOwnerCorrectionEvent,
  recordPostToolEvent
});
