#!/usr/bin/env node
/*
 * standup: a markdown group chat for branch agents.
 *
 * Ported from claude-mem plugin/skills/standup/standup.mjs
 * (Apache-2.0, Copyright 2026 Alex Newman, https://github.com/thedotmack/claude-mem).
 *
 * Changes from the source:
 *   - the room lives in <git-common-dir>/omc-standup/STANDUP.md, shared by every
 *     worktree of one repository and outside the working tree; OMC_STANDUP_FILE
 *     overrides it.
 *   - a lock directory is taken over only when its mtime is older than
 *     OMC_STANDUP_LOCK_STALE_MS (default 30000); each holder writes a uniquely named
 *     token file and releases only that token, so stale reclamation never deletes a
 *     fresh holder.
 *   - prs prints a warning and an empty list when gh is unavailable.
 *   - the watch command is removed; agents are brought in per round instead.
 *   - summation sets status: agreed, and later post, join, agree and summation
 *     calls are refused with exit code 2.
 *
 * Zero deps. Node 20+. Network access happens only through `gh pr list`.
 *
 * Exit codes: 0 ok, 1 usage or error, 2 refused (room exists, or room is closed),
 * 3 room lock held by another writer past the wait time.
 */

import { mkdir, readdir, readFile, writeFile, rmdir, rename, stat, unlink } from "node:fs/promises";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve, sep } from "node:path";
import { hardenWindowsExeSearch } from "./lib/windows-search.mjs";

hardenWindowsExeSearch();

const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 80;
const LOCK_STALE_MS = (() => {
  const raw = process.env.OMC_STANDUP_LOCK_STALE_MS;
  const value = Number(raw);
  return raw && Number.isFinite(value) && value >= 0 ? value : 30_000;
})();

class StandupError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

// ----------------------------------------------------------------------- args
function parseArgs(argv) {
  const cmd = argv[0];
  const opts = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) opts[key] = true;
      else {
        opts[key] = next;
        i++;
      }
    }
  }
  return { cmd, opts };
}

const { cmd, opts } = parseArgs(process.argv.slice(2));

// A string flag given without a value parses as `true`; refuse it instead of
// writing the literal "true" into the room.
function flag(name) {
  const value = opts[name];
  if (value === true) throw new StandupError(`--${name} needs a value`);
  return value;
}

// ------------------------------------------------------------------- git/env
// Runs git (or gh) without a shell. Returns stdout, or null when the command fails.
function run(file, args) {
  try {
    return execFileSync(file, args, {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function gitBranch() {
  const out = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  return out ? out.trim() : null;
}

function agentName() {
  const raw =
    flag("agent") || process.env.STANDUP_AGENT || gitBranch() || "agent";
  const name = String(raw).trim();
  if (!/^[^\s—]+$/.test(name)) {
    throw new StandupError(`invalid agent name "${name}": use one word without spaces or em dashes`);
  }
  return name;
}

// The room is shared by all worktrees: it sits in the git common directory,
// which is outside every working tree and is never committed.
function roomFile() {
  const override = process.env.OMC_STANDUP_FILE;
  if (override) return resolve(override);
  const common = run("git", ["rev-parse", "--git-common-dir"]);
  if (common === null) {
    throw new StandupError("not inside a git repository; set OMC_STANDUP_FILE to choose the room file");
  }
  return join(resolve(common.trim()), "omc-standup", "STANDUP.md");
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function requireRoom() {
  const file = roomFile();
  if (!(await exists(file))) {
    throw new StandupError(`no room at ${file}; run "open" first`);
  }
  return file;
}

function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------- lock
// mkdir is the atomic primitive. Each holder writes a uniquely named token file inside
// the lock directory and releases only that exact path. A stale reaper removes only the
// entry names it observed before checking age, so a release or reclamation that races
// with a replacement lock can never unlink the replacement holder's token.
const LOCK_OWNER_PREFIX = "owner-";

function lockOwnerName(token) {
  return `${LOCK_OWNER_PREFIX}${token}`;
}

function lockOwnerPath(lock, token) {
  return join(lock, lockOwnerName(token));
}

function newLockToken() {
  return `${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}`;
}

function lockTokenPid(entry) {
  if (!entry.startsWith(LOCK_OWNER_PREFIX)) return null;
  const pid = Number.parseInt(entry.slice(LOCK_OWNER_PREFIX.length), 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function lockTokenCreatedMs(entry) {
  if (!entry.startsWith(LOCK_OWNER_PREFIX)) return null;
  const created = Number(entry.slice(LOCK_OWNER_PREFIX.length).split("-")[1]);
  return Number.isFinite(created) && created > 0 ? created : null;
}

// Process start time in unix ms, or null when the platform cannot provide it. Used to tell a reused PID from the process
// that created an aged lock token.
function processStartMs(pid) {
  if (process.platform === "linux") {
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
      const end = statText.lastIndexOf(")");
      if (end < 0) return null;
      const fields = statText.slice(end + 2).split(" ");
      const startTicks = Number(fields[19]);
      const procStat = readFileSync("/proc/stat", "utf8");
      const btimeMatch = procStat.match(/^btime\s+(\d+)/m);
      const btime = btimeMatch ? Number(btimeMatch[1]) : NaN;
      if (!Number.isFinite(startTicks) || !Number.isFinite(btime)) return null;
      return btime * 1000 + (startTicks * 1000) / 100;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }).trim();
      const started = Date.parse(out);
      return Number.isFinite(started) ? started : null;
    } catch {
      return null;
    }
  }
  return null;
}

function processIsZombie(pid) {
  if (process.platform !== "linux") return false;
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = statText.lastIndexOf(")");
    if (end < 0) return false;
    const state = statText.slice(end + 2).split(" ")[0];
    return state === "Z" || state === "X";
  } catch {
    return false;
  }
}

function processIsAlive(pid, tokenCreatedMs) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code !== "EPERM") return false;
  }
  if (processIsZombie(pid)) return false;
  const started = processStartMs(pid);
  if (started !== null && tokenCreatedMs !== null && tokenCreatedMs + 2_000 < started) return false;
  return true;
}

// Unlinks only our token path. A delayed release after a stale takeover sees ENOENT and
// leaves the replacement holder's token untouched.
async function releaseLock(lock, token) {
  try {
    await unlink(lockOwnerPath(lock, token));
  } catch {
    return;
  }
  await rmdir(lock).catch(() => {});
}

async function acquireLock(lock) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  const token = newLockToken();
  for (;;) {
    let created = false;
    try {
      await mkdir(lock);
      created = true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    if (created) {
      try {
        await writeFile(lockOwnerPath(lock, token), "", { flag: "wx" });
      } catch {
        // A delayed stale reaper may remove this still-empty directory before we write our token.
        if (Date.now() >= deadline) return null;
        await sleep(LOCK_RETRY_MS);
        continue;
      }
      // Bind this acquisition to the directory generation mkdir created. If the empty directory was
      // reclaimed and another holder recreated it before our token write, both tokens are present:
      // back off by removing only our token, and let the one whose token remains own the room.
      const entries = await readdir(lock).catch(() => null);
      if (entries !== null && entries.length === 1 && entries[0] === lockOwnerName(token)) return token;
      await unlink(lockOwnerPath(lock, token)).catch(() => {});
      // If both competing acquirers rejected each other, the last unlink leaves an empty directory.
      // Remove it now so retries are not blocked by a fresh lock until the stale threshold; rmdir refuses non-empty.
      await rmdir(lock).catch(() => {});
      if (Date.now() >= deadline) return null;
      await sleep(LOCK_RETRY_MS);
      continue;
    }
    if (!(await takeOverStaleLock(lock))) {
      if (Date.now() >= deadline) return null;
      await sleep(LOCK_RETRY_MS);
    }
  }
}

// Milliseconds since the path was last modified, or null when it does not exist.
async function ageOf(path) {
  try {
    return Date.now() - (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

// Returns true when the lock vanished or was removed, so acquisition may retry at once. Returns false when the lock is fresh
// and must be waited for. Reads entries before checking age: if the lock is replaced in between, the old entry names cannot
// match the replacement holder's token, and the replacement directory's fresh mtime keeps it intact.
async function takeOverStaleLock(lock) {
  let entries;
  try {
    entries = await readdir(lock);
  } catch (err) {
    if (err.code === "ENOENT") return true;
    throw err;
  }
  const ageMs = await ageOf(lock);
  if (ageMs === null) return true;
  if (ageMs < LOCK_STALE_MS) return false;
  // An owner process that is still alive keeps its lock past the age threshold; only a dead, tokenless or PID-reused lock is reclaimed.
  for (const entry of entries) {
    const pid = lockTokenPid(entry);
    if (pid === null) continue;
    let created = lockTokenCreatedMs(entry);
    if (created === null) {
      created = await stat(join(lock, entry)).then((stats) => stats.mtimeMs).catch(() => null);
    }
    if (processIsAlive(pid, created)) return false;
  }
  try {
    for (const entry of entries) await unlink(join(lock, entry));
    await rmdir(lock);
    return true;
  } catch (err) {
    // Gone meanwhile: retry at once. A live acquirer added a fresh token meanwhile: wait.
    return err.code === "ENOENT";
  }
}

async function assertLockOwned(lock, token) {
  const entries = await readdir(lock).catch(() => null);
  if (entries === null || entries.length !== 1 || entries[0] !== lockOwnerName(token)) {
    throw new StandupError(`room lock was taken over by another writer (${lock}); retry later`, 3);
  }
}

async function withLock(file, fn) {
  const lock = `${file}.lock`;
  const token = await acquireLock(lock);
  if (token === null) {
    throw new StandupError(`room is locked by another writer (${lock}); retry later`, 3);
  }
  try {
    return await fn(() => assertLockOwned(lock, token));
  } finally {
    await releaseLock(lock, token);
  }
}

// Replaces the room in one step: the new text goes to a temp file in the same directory, then rename puts it in place, so a
// reader sees the old room or the new one, never a truncated file.
async function replaceRoom(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, text);
  try {
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

// Archive name of a rotated room. The stamp and a random suffix keep it apart from the room and from every earlier archive,
// whatever the room's extension.
function archivePath(file) {
  const stamp = nowIso().replace(/[:T]/g, "-").replace("Z", "");
  const suffix = `-${stamp}-${randomBytes(3).toString("hex")}`;
  return file.endsWith(".md") ? `${file.slice(0, -3)}${suffix}.md` : `${file}${suffix}`;
}

// ------------------------------------------------------------- room document
// Split a room document into { yaml (raw text), body }.
function splitDoc(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { yaml: "", body: text };
  return { yaml: m[1], body: m[2] };
}

// Minimal front-matter readers (zero-dep; we only need a few fields).
function yamlScalar(yaml, key) {
  const re = new RegExp(`^${key}:\\s*(.*)$`, "m");
  const m = yaml.match(re);
  if (!m) return null;
  const inline = m[1].trim();
  // Block scalar (>- , >, | , |-): value is the indented lines that follow.
  if (/^[|>][+-]?$/.test(inline)) {
    const after = yaml.slice(m.index + m[0].length).split("\n").slice(1);
    const lines = [];
    for (const l of after) {
      if (/^\s+\S/.test(l) || l.trim() === "") lines.push(l.trim());
      else break;
    }
    return lines.join(" ").trim();
  }
  return inline.replace(/^["']|["']$/g, "");
}

function yamlList(yaml, key) {
  // Matches:  key:\n  - a\n  - b   (until a non-indented line)
  const re = new RegExp(`^${key}:\\s*\\n((?:\\s*-\\s*.+\\n?)*)`, "m");
  const m = yaml.match(re);
  if (!m) return [];
  return m[1]
    .split("\n")
    .map((l) => l.replace(/^\s*-\s*/, "").trim())
    .filter(Boolean);
}

// Parse chat turns: each starts with "### <agent> — <iso>". The timestamp must match nowIso(), so an ordinary Markdown
// heading inside a post is not read as a speaker turn.
function parseTurns(body) {
  const turns = [];
  const re = /^###\s+(.+?)\s+—\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\s*$/gm;
  let m;
  const heads = [];
  while ((m = re.exec(body))) {
    heads.push({ agent: m[1].trim(), ts: m[2].trim(), idx: m.index, end: re.lastIndex });
  }
  for (let i = 0; i < heads.length; i++) {
    const start = heads[i].end;
    const stop = i + 1 < heads.length ? heads[i + 1].idx : body.length;
    turns.push({
      agent: heads[i].agent,
      ts: heads[i].ts,
      text: body.slice(start, stop).trim(),
    });
  }
  return turns;
}

// Append a turn under "## Chat" while holding the lock. Adds the author to
// participants if missing. Refuses to write once the room is closed.
async function appendTurn(file, { agent, message, agree }) {
  await withLock(file, async (assertOwned) => {
    const { yaml, body } = splitDoc(await readFile(file, "utf8"));
    if (yamlScalar(yaml, "status") === "agreed") {
      throw new StandupError("room is closed (status: agreed)", 2);
    }

    let newYaml = yaml;
    const participants = yamlList(yaml, "participants");
    if (!participants.includes(agent)) {
      newYaml = yaml.replace(
        /^participants:\s*\n((?:\s*-\s*.+\n?)*)/m,
        (full) => full.replace(/\n?$/, `\n  - ${agent}\n`),
      );
      if (newYaml === yaml) {
        newYaml = yaml.trimEnd() + `\nparticipants:\n  - ${agent}\n`;
      }
    }

    let block = `\n### ${agent} — ${nowIso()}\n\n${message.trim()}\n`;
    if (agree) block += `\nAGREE: ${agree.trim().replace(/\s+/g, " ")}\n`;

    let newBody = body;
    if (!/^##\s+Chat\s*$/m.test(newBody)) newBody += `\n## Chat\n`;
    newBody = newBody.replace(/\s*$/, "\n") + block;

    await assertOwned();
    await replaceRoom(file, `---\n${newYaml.replace(/\n?$/, "\n")}---\n${newBody}`);
  });
}

// -------------------------------------------------------------------- helpers
// Parse a time window like "1h", "4h", "24h", "7d", "30m", "2w" into
// milliseconds. "all" / "any" / "none" (or nothing) → null, meaning no filter.
// Anything unrecognized → null with a warning, so a typo widens rather than
// silently hiding worktrees.
function parseWindowMs(s) {
  if (!s || s === true) return null;
  const v = String(s).trim().toLowerCase();
  if (v === "all" || v === "any" || v === "none" || v === "*") return null;
  const m = v.match(/^(\d+)\s*([mhdw])$/);
  if (!m) {
    console.error(`standup: unrecognized window "${s}" — showing all`);
    return null;
  }
  const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[m[2]];
  return Number(m[1]) * unit;
}

// Human-friendly "time since" for a unix-ms timestamp.
function humanAge(ms) {
  if (!ms) return "unknown";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

// The most recent moment a worktree saw work: the newest of its last commit
// time and any uncommitted change (staged, modified, or untracked). Returns
// unix ms, or 0 when nothing can be determined.
function pathActivityMs(path) {
  try {
    const stats = lstatSync(path);
    return Math.max(stats.mtimeMs, stats.ctimeMs);
  } catch {
    return 0;
  }
}

// Activity of the nearest existing ancestor of `start` inside the worktree, so deleting a whole tracked directory still
// records the removal at the highest directory that remains.
function ancestorActivityMs(worktree, start) {
  const root = resolve(worktree);
  let current = start;
  for (;;) {
    const mt = pathActivityMs(current);
    if (mt > 0) return mt;
    if (resolve(current) === root) return 0;
    const parent = dirname(current);
    if (parent === current) return 0;
    const resolvedParent = resolve(parent);
    if (resolvedParent !== root && !resolvedParent.startsWith(`${root}${sep}`)) return 0;
    current = parent;
  }
}

function isRepoDir(path) {
  try {
    if (lstatSync(path).isSymbolicLink()) return false;
    lstatSync(join(path, ".git"));
    return true;
  } catch {
    return false;
  }
}

function worktreeActivityMs(path, visited = new Set()) {
  let canonical;
  try {
    canonical = realpathSync(path);
  } catch {
    canonical = resolve(path);
  }
  if (visited.has(canonical)) return 0;
  visited.add(canonical);
  let last = 0;
  const sec = run("git", ["-C", path, "log", "-1", "--format=%ct"]);
  if (sec && sec.trim()) last = Math.max(last, Number(sec.trim()) * 1000);
  // --no-optional-locks: the status refresh would take the worktree's index.lock, which a branch agent's git add or commit needs.
  // -z prints paths verbatim (no quotePath C-escaping), NUL-delimited; a rename or copy entry is followed by its original path.
  // --untracked-files=all lists files inside an untracked directory separately, so an edited child file is seen even when
  // the directory's own mtime is old. A deleted path has no mtime; its parent directory's mtime records the removal.
  const out = run("git", ["--no-optional-locks", "-C", path, "status", "--porcelain", "-z", "--untracked-files=all"]);
  if (out === null) return last;
  const entries = out.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const p = entry.slice(3);
    const renamed = xy.includes("R") || xy.includes("C");
    const changedPaths = [p];
    if (renamed && i + 1 < entries.length) changedPaths.push(entries[++i]);
    for (const changed of changedPaths) {
      const full = join(path, changed);
      // lstat reads a symlink itself instead of its target; ctime catches metadata-only changes such as chmod +x.
      let mt = pathActivityMs(full);
      if (renamed || mt === 0) {
        // A rename preserves the file's mtime and a deleted path has no stat, so use the nearest existing ancestor's activity.
        const parentMt = ancestorActivityMs(path, dirname(full));
        if (parentMt > mt) mt = parentMt;
      }
      // A dirty submodule is reported as its directory, whose mtime stays old when an existing child file is edited.
      if (isRepoDir(full)) {
        const submoduleMt = worktreeActivityMs(full, visited);
        if (submoduleMt > mt) mt = submoduleMt;
      }
      if (mt > last) last = mt;
    }
  }
  return last;
}

// List git worktrees as { branch, path }. Skips detached / bare entries.
function gitWorktrees() {
  const out = run("git", ["worktree", "list", "--porcelain"]);
  if (out === null) return [];
  const items = [];
  let cur = {};
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) cur = { path: line.slice(9).trim() };
    else if (line.startsWith("branch "))
      cur.branch = line.slice(7).replace("refs/heads/", "").trim();
    else if (line.trim() === "") {
      if (cur.path && cur.branch) items.push(cur);
      cur = {};
    }
  }
  if (cur.path && cur.branch) items.push(cur);
  return items;
}

// Open PRs via the gh CLI. Returns null when gh is unavailable, unauthenticated,
// or the repository has no GitHub remote.
function ghPRs() {
  const out = run("gh", [
    "pr", "list", "--state", "open", "--limit", "200",
    "--json", "number,title,headRefName,updatedAt,author,isDraft",
  ]);
  if (out === null) return null;
  try {
    return JSON.parse(out);
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ commands
async function cmdPRs() {
  const prs = ghPRs();
  if (prs == null) {
    console.error("standup: gh unavailable, unauthenticated, or no GitHub remote; no PRs listed (try `gh auth login`)");
  }
  const windowMs = parseWindowMs(flag("since"));
  const now = Date.now();
  let rows = (prs ?? []).map((p) => ({
    number: p.number,
    title: p.title,
    branch: p.headRefName,
    author: p.author?.login || "",
    isDraft: !!p.isDraft,
    updatedAt: p.updatedAt || null,
    updatedMs: p.updatedAt ? Date.parse(p.updatedAt) : 0,
    age: p.updatedAt ? humanAge(Date.parse(p.updatedAt)) : "unknown",
  }));
  if (windowMs != null) rows = rows.filter((p) => p.updatedMs && now - p.updatedMs <= windowMs);
  rows.sort((a, b) => b.updatedMs - a.updatedMs);
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!rows.length) {
    console.error(windowMs != null ? `no open PRs updated within "${opts.since}"` : `no open PRs`);
    return;
  }
  for (const p of rows) {
    const draft = p.isDraft ? " [draft]" : "";
    console.log(`#${p.number}\t${p.age.padEnd(8)}\t${p.branch}\t${p.title}${draft}`);
  }
}

async function cmdWorktrees() {
  const here = process.cwd();
  const windowMs = parseWindowMs(flag("since"));
  const now = Date.now();
  let rows = gitWorktrees().map((w) => {
    const activityMs = worktreeActivityMs(w.path);
    return {
      branch: w.branch,
      path: w.path,
      current: w.path === here,
      lastActivity: activityMs
        ? new Date(activityMs).toISOString().replace(/\.\d{3}Z$/, "Z")
        : null,
      lastActivityMs: activityMs,
      age: humanAge(activityMs),
    };
  });
  // Scope to the window (commits OR uncommitted edits inside it), newest first.
  if (windowMs != null) {
    rows = rows.filter((w) => w.lastActivityMs && now - w.lastActivityMs <= windowMs);
  }
  rows.sort((a, b) => (b.lastActivityMs || 0) - (a.lastActivityMs || 0));

  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!rows.length) {
    console.error(
      windowMs != null
        ? `no worktrees active within "${opts.since}"; widen the window or use --since all`
        : `no worktrees found`,
    );
    return;
  }
  for (const w of rows) {
    const mine = w.current ? "  (current)" : "";
    console.log(`${w.age.padEnd(8)}\t${w.branch}\t${w.path}${mine}`);
  }
}

async function cmdOpen() {
  const agent = agentName();
  const goal = flag("goal");
  const prompt = flag("prompt");
  if (!goal || !prompt) throw new StandupError("open needs --goal and --prompt");

  const file = roomFile();
  await mkdir(dirname(file), { recursive: true });
  await withLock(file, async (assertOwned) => {
    if (await exists(file)) {
      if (!opts.force) {
        throw new StandupError(`room exists: ${file} (use --force to rotate it aside)`, 2);
      }
      const archived = archivePath(file);
      await rename(file, archived);
      console.error(`rotated existing room to ${archived}`);
    }
    const ts = nowIso();
    const fold = (s) => s.replace(/\s+/g, " ").trim();
    // The opener does not join the room: participants are the agents that post.
    const doc = `---
channel: STANDUP
opened_by: ${agent}
opened_at: ${ts}
status: open
goal: >-
  ${fold(goal)}
prompt: >-
  ${fold(prompt)}
participants:
protocol: |
  1. Before each turn, READ the whole file. Only respond to messages posted
     after your previous turn.
  2. Append your turn at the end of "## Chat" as:
         ### <agent> — <ISO-8601 UTC>
         <your message>
  3. To register consensus, include a line exactly: "AGREE: <deliverable>"
  4. When every participant has an AGREE line for the same deliverable, the
     facilitator appends "## SUMMATION" and sets status: agreed.
  5. New agent joining? Add yourself to participants and say Hello in Chat.
---

# Standup — group chat

The room is open. Post under **## Chat** following the protocol above.

## Chat
`;
    await assertOwned();
    await replaceRoom(file, doc);
  });
  console.log(`opened ${file} (opened by "${agent}")`);
}

async function cmdJoin() {
  const agent = agentName();
  const file = await requireRoom();
  const message =
    flag("message") || `Hello! I'm \`${agent}\`. Joining the room and listening.`;
  await appendTurn(file, { agent, message });
  console.log(`joined as "${agent}"`);
}

async function cmdPost() {
  const agent = agentName();
  const message = flag("message");
  if (!message) throw new StandupError("post needs --message");
  const file = await requireRoom();
  await appendTurn(file, { agent, message, agree: flag("agree") });
  console.log(`posted as "${agent}"`);
}

async function cmdAgree() {
  const agent = agentName();
  const deliverable = flag("deliverable");
  if (!deliverable) throw new StandupError("agree needs --deliverable");
  const file = await requireRoom();
  await appendTurn(file, {
    agent,
    message: flag("message") || `I'm in. AGREE on the deliverable below.`,
    agree: deliverable,
  });
  console.log(`agreed as "${agent}": ${deliverable}`);
}

async function cmdRead() {
  const file = await requireRoom();
  const raw = await readFile(file, "utf8");
  if (!opts.since && !opts.tail) {
    console.log(raw.trimEnd());
    return;
  }
  const { body } = splitDoc(raw);
  let turns = parseTurns(body);
  if (opts.since) {
    // turns after the named agent's last post
    let lastIdx = -1;
    turns.forEach((t, i) => {
      if (t.agent === flag("since")) lastIdx = i;
    });
    if (lastIdx >= 0) turns = turns.slice(lastIdx + 1);
  }
  if (opts.tail) {
    const tail = Number(flag("tail"));
    if (!Number.isInteger(tail) || tail < 1) throw new StandupError("--tail needs a positive integer");
    turns = turns.slice(-tail);
  }
  for (const t of turns) console.log(`### ${t.agent} — ${t.ts}\n${t.text}\n`);
}

async function cmdStatus() {
  const file = await requireRoom();
  const { yaml, body } = splitDoc(await readFile(file, "utf8"));
  const participants = yamlList(yaml, "participants");
  const status = yamlScalar(yaml, "status") || "open";
  const turns = parseTurns(body);
  // latest AGREE per agent
  const agreeByAgent = new Map();
  for (const t of turns) {
    const matches = [...t.text.matchAll(/^AGREE:\s*(.+)$/gm)];
    if (matches.length > 0) agreeByAgent.set(t.agent, matches.at(-1)[1].trim());
  }
  const norm = (s) => s.replace(/\s+/g, " ").trim();
  const agreedValues = participants.map((p) => agreeByAgent.get(p) || null);
  const allAgreed =
    participants.length > 0 &&
    agreedValues.every(Boolean) &&
    new Set(agreedValues.map(norm)).size === 1;
  console.log(`channel : ${file}`);
  console.log(`status  : ${status}`);
  console.log(`goal    : ${yamlScalar(yaml, "goal") || "(see file)"}`);
  console.log(`turns   : ${turns.length}`);
  console.log(`participants (${participants.length}):`);
  for (const p of participants) {
    const a = agreeByAgent.get(p);
    console.log(`  - ${p}${a ? `  AGREE: ${a}` : "  no agree yet"}`);
  }
  console.log(`consensus: ${allAgreed}`);
}

async function cmdSummation() {
  const agent = agentName();
  const text = flag("text");
  if (!text) throw new StandupError("summation needs --text");
  const file = await requireRoom();
  await withLock(file, async (assertOwned) => {
    const { yaml, body } = splitDoc(await readFile(file, "utf8"));
    if (yamlScalar(yaml, "status") === "agreed") {
      throw new StandupError("room is already closed (status: agreed)", 2);
    }
    const newYaml = yaml.replace(/^status:\s*.+$/m, "status: agreed");
    const block = `\n## SUMMATION\n\n_by ${agent} — ${nowIso()}_\n\n${text.trim()}\n`;
    await assertOwned();
    await replaceRoom(
      file,
      `---\n${newYaml.replace(/\n?$/, "\n")}---\n${body.replace(/\s*$/, "\n")}${block}`,
    );
  });
  console.log(`summation written; status → agreed`);
}

const USAGE = `standup — markdown group chat for multiple coding agents

usage: standup <command> [--flags]

  open      --goal "..." --prompt "..." [--force]   create the room; --force rotates the old one aside
  worktrees [--since 4h] [--json]                   worktrees newest first; --since keeps those active in the window
  prs       [--since 4h] [--json]                   open GitHub PRs via gh, newest first (empty without gh)
  join      [--agent N] [--message "..."]           add yourself and say hello
  post      --message "..." [--agree "..."] [--agent N]   append a turn
  agree     --deliverable "..." [--agent N]         append an AGREE turn
  read      [--tail N] [--since AGENT]              print the room, or only chat turns after an agent / at the tail
  status                                            participants, AGREEs and consensus
  summation --text "..." [--agent N]                write the SUMMATION and close the room

agent defaults to STANDUP_AGENT, then your git branch.
room defaults to <git-common-dir>/omc-standup/STANDUP.md; override with OMC_STANDUP_FILE.
exit codes: 0 ok, 1 usage or error, 2 refused (room exists or closed), 3 lock held by another writer.`;

const table = {
  open: cmdOpen,
  worktrees: cmdWorktrees,
  prs: cmdPRs,
  join: cmdJoin,
  post: cmdPost,
  agree: cmdAgree,
  read: cmdRead,
  status: cmdStatus,
  summation: cmdSummation,
};

if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log(USAGE);
  process.exitCode = cmd ? 0 : 1;
} else if (!Object.hasOwn(table, cmd)) {
  console.error(`standup: unknown command "${cmd}"\n\n${USAGE}`);
  process.exitCode = 1;
} else {
  try {
    await table[cmd]();
  } catch (err) {
    console.error(`standup: ${err.message}`);
    process.exitCode = err instanceof StandupError ? err.code : 1;
  }
}
