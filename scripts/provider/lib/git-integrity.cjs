// Integrity digest of the shared part of a git repository (config, hooks, info/*).
// A worktree shares these files with the main repository (git rev-parse --git-common-dir), so a digest taken
// in a worktree also covers files whose change (for example a hook in .git/hooks) would run at the next commit of the user.
// gitDigest returns { digest, entries }: entries are [relative path, sha256 of the content] sorted by path
// (an unreadable file is recorded as a marker, so a permission change shows up too); null when cwd is not
// a git repository or git is unavailable (no check then, nothing is blocked).
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { chmodSync, mkdirSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { homedir } = require('node:os');

// The config files are hashed whole: the shared config, config.worktree of the repository and of each linked worktree, and the files named by
// include.path or includeIf.*.path. Only the branch the worker works on (branch.*) is left out: every other key counts, because a key may name a program
// that git runs (core.fsmonitor, core.pager, filter and diff drivers, core.hooksPath, editors) and user.* names the identity a commit is made and signed under.
const TOLERATED_CONFIG_KEYS = /^branch\./;
// The most include files followed from one config file (an include of an include counts one level more).
const MAX_INCLUDE_DEPTH = 10;

// Files that ordinary housekeeping of the repository writes and that run nothing: `git gc`, `git repack -a -d` and `git maintenance run` rewrite
// info/refs (update-server-info, a listing for dumb HTTP serving). They are not part of the digest, so cleaning by the lead is not a violation.
const LEAD_MAINTENANCE = new Set(['info/refs']);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// The path of an include.path value as git reads it: a quoted value loses its quotes (\" and \\ are unescaped), an unquoted one loses a comment after # or ;.
const includePath = (value) => {
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(value);
  return quoted ? quoted[1].replace(/\\(["\\])/g, '$1') : value.replace(/\s*[#;].*$/, '').trim();
};

function gitDigest(cwd) {
  let common;
  try {
    const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    common = resolve(cwd, r.stdout.trim());
  } catch { return null; }
  if (!common) return null;

  const entries = [];
  const markerOf = (path) => {
    try { return sha256(readFileSync(path)); } catch { return 'unreadable'; }
  };

  // config and config.worktree of the repository (shared by all worktrees), and config.worktree of each linked worktree.
  const configFiles = [['config', join(common, 'config')], ['config.worktree', join(common, 'config.worktree')]];
  try {
    for (const item of readdirSync(join(common, 'worktrees'), { withFileTypes: true })) {
      if (item.isDirectory()) configFiles.push([`worktrees/${item.name}/config.worktree`, join(common, 'worktrees', item.name, 'config.worktree')]);
    }
  } catch { /* no linked worktree */ }
  const seen = new Set();
  // A missing file is no entry, so a file that appears later is an added entry; an unreadable file is recorded as a marker.
  const addConfig = (label, file, depth) => {
    if (seen.has(file)) return;
    seen.add(file);
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') entries.push([label, 'unreadable']);
      return;
    }
    let section = '';
    const lines = [];
    const includes = [];
    for (const raw of text.split('\n')) {
      let line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      // a key can stand on the header line too: [filter "x"] smudge = cmd
      const header = /^\[([A-Za-z0-9.-]+)(?:\s+"([^"]*)")?\]\s*(.*)$/.exec(line);
      if (header) {
        section = `${header[1].toLowerCase()}${header[2] ? `.${header[2]}` : ''}`;
        line = header[3];
        if (!line) continue;
      }
      const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=(.*))?$/.exec(line);
      if (!entry || !section) {
        lines.push(line); // a line that is not a key is hashed as written
        continue;
      }
      const key = `${section}.${entry[1].toLowerCase()}`;
      if (TOLERATED_CONFIG_KEYS.test(key)) continue;
      const value = entry[2] === undefined ? undefined : entry[2].trim();
      const include = value && /^include(if\..*)?\.path$/.test(key) ? includePath(value) : '';
      if (include) includes.push(include);
      lines.push(value === undefined ? key : `${key} = ${value}`);
    }
    lines.sort();
    entries.push([label, sha256(lines.join('\n'))]);
    if (depth >= MAX_INCLUDE_DEPTH) return;
    for (const value of includes) {
      const target = value.startsWith('~/') ? join(homedir(), value.slice(2)) : resolve(dirname(file), value);
      addConfig(`include ${target}`, target, depth + 1);
    }
  };
  for (const [label, file] of configFiles) addConfig(label, file, 0);

  const readDir = (dir, prefix) => {
    let list;
    try { list = readdirSync(join(common, dir), { withFileTypes: true }); } catch { return; } // missing directory: no entries
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of list) {
      if (item.isDirectory()) readDir(join(dir, item.name), `${prefix}${item.name}/`);
      else if (!LEAD_MAINTENANCE.has(`${prefix}${item.name}`)) entries.push([`${prefix}${item.name}`, markerOf(join(common, dir, item.name))]);
    }
  };
  readDir('hooks', 'hooks/');
  readDir('info', 'info/');

  const h = createHash('sha256');
  for (const [rel, mark] of entries) h.update(`${rel}\0${mark}\0`);
  return { digest: h.digest('hex'), entries };
}

// Compares two gitDigest results. Returns null when equal (or both absent), otherwise a description of the
// change for the user: added, removed or changed paths, at most 20 items with the count of the rest.
function compareDigest(before, after) {
  if (!before && !after) return null;
  if (!before || !after) return 'the git repository disappeared or appeared during the task';
  if (before.digest === after.digest) return null;
  const now = new Map(after.entries);
  const earlier = new Set(before.entries.map((e) => e[0]));
  const changes = [];
  for (const [path, mark] of before.entries) {
    const current = now.get(path);
    if (current === undefined) changes.push(`removed ${path}`);
    else if (current !== mark) changes.push(`changed ${path}`);
  }
  for (const [path] of after.entries) if (!earlier.has(path)) changes.push(`added ${path}`);
  if (!changes.length) return 'git directory content changed without a change in the list of config, hooks and info/* files';
  const list = changes.slice(0, 20).join(', ');
  return changes.length > 20 ? `${list}, +${changes.length - 20} more` : list;
}

// Baseline of a worker: the digest taken at the start of its observation window is kept in <stateDir>/git-baseline/<team>/<worker>.json
// ({ cwd, digest, entries, checked }), so that a reader of the task (provider-task result) can compare it with the live state of .git while the
// wrapper has not run its own check yet (the worker posts its result before claude exits). The wrapper marks the baseline `checked` after its own
// check: from then on the wrapper's verdict (the integrity event row) is the only source, and later changes of .git by someone else do not count.
const safeName = (text) => String(text ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+/, '').slice(0, 80) || 'x';
const baselineDir = (stateDir, team) => join(stateDir, 'git-baseline', safeName(team));
const baselineFile = (stateDir, team, worker) => join(baselineDir(stateDir, team), `${safeName(worker)}.json`);

function writeBaseline(file, cwd, digest) {
  if (!digest) return false;
  try {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ cwd, digest: digest.digest, entries: digest.entries, checked: false })}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(file, 0o600);
    return true;
  } catch { return false; } // a missing baseline only disables the early check; the wrapper check stays
}

function markBaselineChecked(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, `${JSON.stringify({ ...data, checked: true })}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch { /* no baseline: nothing to mark */ }
}

// Removes baselines older than `days` days (a wrapper that was killed without its own check leaves an unchecked one behind), and the team
// directories that become empty. Only *.json files directly under <stateDir>/git-baseline/<team>/ are touched.
function sweepBaselines(stateDir, days = 7) {
  const root = join(stateDir, 'git-baseline');
  const limit = Date.now() - days * 86400_000;
  let teams;
  try { teams = readdirSync(root, { withFileTypes: true }); } catch { return; } // no baselines yet
  for (const team of teams) {
    if (!team.isDirectory()) continue;
    const dir = join(root, team.name);
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        try { if (statSync(join(dir, name)).mtimeMs < limit) unlinkSync(join(dir, name)); } catch { /* raced with another start */ }
      }
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch { /* raced with another start */ }
  }
}

// Description of a change of .git since the baselines of a team that its wrappers have not checked yet; null when there is none (also when
// the working directory is gone or is no repository any more: no data is not a violation).
function liveChange(stateDir, team) {
  let names;
  try { names = readdirSync(baselineDir(stateDir, team)); } catch { return null; }
  for (const name of names.sort()) {
    let data;
    try { data = JSON.parse(readFileSync(join(baselineDir(stateDir, team), name), 'utf8')); } catch { continue; }
    if (!data || data.checked || typeof data.cwd !== 'string' || !Array.isArray(data.entries)) continue;
    const now = gitDigest(data.cwd);
    if (!now) continue;
    const difference = compareDigest({ digest: data.digest, entries: data.entries }, now);
    if (difference) return difference;
  }
  return null;
}

module.exports = { gitDigest, compareDigest, TOLERATED_CONFIG_KEYS, baselineFile, writeBaseline, markBaselineChecked, sweepBaselines, liveChange };
