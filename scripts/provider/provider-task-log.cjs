#!/usr/bin/env node
// Task journal of provider tasks, built from the team transcript. `provider-task-log.cjs <id>` prints a JSON row
// (no write); `provider-task-log.cjs write <id>` appends the row to <stateDir>/tasks.jsonl (at most once per id,
// rotation to .1 at 8 MiB, switch OMC_PROVIDER_TASK_LOG=off). The row holds metadata only: id, team, session,
// status (verdict.status from the task file), duration (from the task file to the last transcript timestamp or the
// `end` row of the worker event journal), the ordered model (started_with.model from the worker event journal, the
// fallback is the haiku model of the profile, which is the sonnet model without a haiku one) and the used model
// (message.model of the transcript, the last answer wins), tokens from usage (summed over unique message.id
// answers, from the first row of an id; a row without message.id is counted per row: in, out, cache =
// cache_creation + cache_read), the context window fill = the HIGHEST fill of ONE turn (in + cache_creation +
// cache_read + out) divided by the window (profile.contextWindow when the used or ordered model has [1m] or the
// used model is one of the profile models or starts with a profile model id prefix; otherwise 200 000; the
// transcript stores message.model without the suffix, e.g. the model of a session run on a [1m] variant), turns =
// the number of unique message.id answers (a row without message.id is a turn); assistant rows with model
// '<synthetic>' (API error, text 'API Error: ...') are skipped everywhere: not a turn, not the used model, not
// has_text (empty_response), not tokens or fill; only synthetic rows = empty_response.
// Bash calls (tool_use name=Bash) with failures (is_error in the paired tool_result) and the code of the last
// call (toolUseResult.returnCode when a number; otherwise with is_error the N of 'Exit code <N>' at the start of
// the tool_result content, the content a string or an array of {type:'text',text} blocks; is_error without the
// pattern (hook denial, interruption) = 1; without is_error 0), the number of advisor consultations (end rows of the
// advisor journal whose job_id starts with <team>/), warnings very_short_run (duration < 45 s), empty_response (no
// assistant row has non-empty text), success_without_changes (git diff base..branch empty with status success;
// without the branch or the repo the git fields stay null and there is no warning), model_mismatch. The failure
// class comes from the worker event journal (the class field). Extra fields: branch, base_sha (12 characters, so
// it survives the redaction of 40+ character blobs; the base is the worktree baseCommit (the branch's actual base)
// when present, else the merge-base with HEAD, or when the worker branch is already an ancestor of HEAD the task-start
// SHA recorded in the task file), files_changed/added/removed
// (numbers only, from git diff --shortstat, no file paths) and the options of taskRow(id, opts) and writeRow(id, opts): { env, profile,
// git: false (skips git), gitBin }; the git binary is opts.gitBin, then OMC_PROVIDER_TASK_GIT_BIN, then 'git'.
// Redaction (mask) is applied to every text field of the row and of the header: no task text, answers, paths or secrets.
// Zero counted from the transcript stays zero in the row and the header ("failures 0", "turns 0"), and null means
// only "could not be determined" (no transcript file): tokens_*, turns, bash_calls and bash_failures are null only
// without a transcript file; bash_last_code is unchanged (null = no Bash results in the transcript). denied_tools (only with
// OMC_PROVIDER_DENIAL_NOTICE=1 and at least one refusal): the names of the tools refused in the transcript, unique, in order;
// names only, never arguments. A refusal is a user row with toolDenialKind (undocumented by Claude Code); its is_error
// tool_results name the refused tools. Interrupted and cancelled kinds and toolDenialByPerson: true do not count.
// With require the module exports { taskRow, writeRow, resultHeader, projectIdentifier } and does nothing else (main runs only with require.main === module).
'use strict';
const { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { homedir, tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { loadProfile, stateDirOf, statePath } = require('./lib/profile.cjs');
const { liveChange } = require('./lib/git-integrity.cjs');
const { mask } = require('./lib/redact.cjs');
const { EXIT, FAILURE_CLASSES, TASK_WARNINGS, taskSubject } = require('./lib/vocab.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');

const ROTATE_BYTES = 8 * 1024 * 1024; // bytes; rotation threshold of tasks.jsonl (tests change it with OMC_PROVIDER_TASK_LOG_ROTATE_BYTES)
const SHORT_RUN_S = 45;
const DEFAULT_WINDOW = 200_000;
const has1m = (s) => typeof s === 'string' && s.includes('[1m]');
const without1m = (s) => String(s).replace(/\[1m\]$/, '');

// Switch OMC_PROVIDER_DENIAL_NOTICE=1: the refused tools are added to the row and the header.
const denialNoticeOn = (env) => env.OMC_PROVIDER_DENIAL_NOTICE === '1';
// Refusal kinds that are not a refusal of the tool (the call was interrupted or cancelled).
const NOT_REFUSAL_KINDS = new Set(['interrupted', 'cancelled']);
// Refusal of a user row (Claude Code 2.1.x): toolDenialKind sits on the row itself, not on the tool_result block. Interrupted
// and cancelled kinds and a refusal by a person (toolDenialByPerson) are not refusals.
const isRefusalRow = (w) => typeof w.toolDenialKind === 'string' && !NOT_REFUSAL_KINDS.has(w.toolDenialKind) && w.toolDenialByPerson !== true;

// Model ids of the profile by alias: the haiku model is optional and falls back to the sonnet one.
const modelId = (profile, alias) => profile.models?.[alias]?.id ?? (alias === 'haiku' ? profile.models?.sonnet?.id : undefined);

// Context window of the used model: the window of the profile when the used or ordered model has the [1m]
// suffix, or the used model is a model of the profile or starts with one of its model id prefixes.
const windowFor = (profile, modelUsed, modelOrdered) => {
  const ids = ['opus', 'sonnet', 'haiku'].map((a) => modelId(profile, a)).filter(Boolean).map(without1m);
  const prefixes = profile.modelIdPrefixes ?? [];
  const known = typeof modelUsed === 'string' && (ids.includes(without1m(modelUsed)) || prefixes.some((p) => modelUsed.startsWith(p)));
  return has1m(modelUsed) || has1m(modelOrdered) || known ? profile.contextWindow : DEFAULT_WINDOW;
};

// JSONL rows: broken lines are skipped, a missing file is an empty array.
const readJsonlRows = (file) => {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a damaged line does not stop the reader */ }
  }
  return out;
};

// Rows point=team-worker and team=task team of the worker event journal: session_id, started_with and name from
// the newest row that has them (the `end` row carries no session_id), class and the end marker from the last row
// with a class field / result=end; the class integrity of any row wins (a later row must not hide it), and so does a live change of .git against the baseline of a worker whose wrapper has not checked it yet (the result is read before claude exits).
const sessionOfTask = (profile, env, team) => {
  const rows = readJsonlRows(statePath(profile, env, 'workers.jsonl')).filter((w) => w && w.point === 'team-worker' && w.team === team);
  if (!rows.length) return null;
  const fromEnd = [...rows].reverse();
  const withField = (field) => fromEnd.find((w) => w[field] != null);
  return {
    session_id: typeof withField('session_id')?.session_id === 'string' ? withField('session_id').session_id : null,
    started_with: withField('started_with')?.started_with && typeof withField('started_with').started_with === 'object' ? withField('started_with').started_with : null,
    name: typeof withField('name')?.name === 'string' ? withField('name').name : null,
    class: rows.some((w) => w.class === FAILURE_CLASSES.INTEGRITY) || liveChange(stateDirOf(profile, env), team) ? FAILURE_CLASSES.INTEGRITY : fromEnd.find((w) => w.class != null)?.class ?? null,
    end_ts: fromEnd.find((w) => w.result === 'end' && typeof w.ts === 'string')?.ts ?? null,
  };
};

// Transcript <session_id>.jsonl: searched in all subdirectories of <home>/.claude/projects/, the home as userHome reads it (the directory name is not rebuilt from the cwd).
const findTranscript = (sid, env) => {
  if (!sid) return null;
  const projects = join(userHome(env), '.claude', 'projects');
  let dirs;
  try { dirs = readdirSync(projects, { withFileTypes: true }); } catch { return null; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const file = join(projects, d.name, `${sid}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
};

// Content of a tool_result: a string or an array of {type:'text', text} blocks.
const resultText = (c) => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
  return '';
};
// Code of the last Bash call: returnCode, when it is a number, wins; otherwise with is_error the N of 'Exit code <N>' at the start
// of the tool_result content; is_error without the pattern (hook denial, interruption) = 1; without is_error 0.
const bashCode = (toolResult, toolUseResult) => {
  const rc = toolUseResult && toolUseResult.returnCode;
  if ((typeof rc === 'number' || (typeof rc === 'string' && rc.trim() !== '')) && Number.isFinite(Number(rc))) return Number(rc);
  if (!toolResult.is_error) return 0;
  const m = /^Exit code (\d+)/.exec(resultText(toolResult.content));
  return m ? Number(m[1]) : 1;
};

// Numbers from the transcript: turns (unique message.id), model, tokens (sum of usage over unique ids, from the
// first row), the highest fill of one turn, Bash (tool_use -> tool_result by tool_use_id), text (for
// empty_response), the last timestamp. Assistant rows with message.model '<synthetic>' (an API error row) are
// skipped in turns, the used model, has_text, the window fill and the token sums.
const analyzeTranscript = (file) => {
  const out = { turns: 0, synthetic_turns: 0, model_used: null, tokens_in: 0, tokens_out: 0, tokens_cache: 0, fill_max: 0, bash_calls: 0, bash_failures: 0, bash_last_code: null, denied_tools: [], has_text: false, last_ts: null };
  const bash = new Map(); // tool_use_id -> whether the last tool_result was an error
  const toolNames = new Map(); // tool_use_id -> name of the tool, every tool (for the refused tools)
  const seenIds = new Set(); // message.id values already counted
  for (const w of readJsonlRows(file)) {
    if (typeof w.timestamp === 'string') out.last_ts = w.timestamp;
    const m = w.message;
    if (w.type === 'assistant') {
      if (m && m.model === '<synthetic>') { out.synthetic_turns++; continue; }
      // Deduplication by message.id: the transcript writes one assistant row per content block; rows of the same
      // answer share the message.id and have identical usage, so turns and tokens are counted once per id, from the
      // first row; a row without message.id is counted per row. Content blocks (text, tool_use) differ per row, so
      // text and Bash are counted from every row.
      const mid = m && typeof m.id === 'string' && m.id ? m.id : null;
      const newTurn = !mid || !seenIds.has(mid);
      if (mid && newTurn) seenIds.add(mid);
      if (newTurn) {
        out.turns++;
        if (m && typeof m.model === 'string' && m.model) out.model_used = m.model;
        const u = m && m.usage;
        if (u && typeof u === 'object') {
          const inTokens = Number(u.input_tokens) || 0;
          const outTokens = Number(u.output_tokens) || 0;
          const cache = (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
          out.tokens_in += inTokens;
          out.tokens_out += outTokens;
          out.tokens_cache += cache;
          // The window fill measures the context of ONE turn, not the sum over turns (the sum counts the context many times).
          out.fill_max = Math.max(out.fill_max, inTokens + outTokens + cache);
        }
      }
      const c = m && Array.isArray(m.content) ? m.content : [];
      for (const b of c) {
        if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.has_text = true;
        if (b && b.type === 'tool_use' && b.name === 'Bash' && typeof b.id === 'string') { out.bash_calls++; bash.set(b.id, false); }
        if (b && b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') toolNames.set(b.id, b.name);
      }
    } else if (w.type === 'user') {
      const c = m && Array.isArray(m.content) ? m.content : [];
      const refusal = isRefusalRow(w);
      for (const b of c) {
        if (b && b.type === 'tool_result' && typeof b.tool_use_id === 'string' && bash.has(b.tool_use_id)) {
          bash.set(b.tool_use_id, Boolean(b.is_error)); // the last tool result wins
          out.bash_last_code = bashCode(b, w.toolUseResult);
        }
        // A refusal row: the is_error tool_results of the row name the refused tools; a success block of the same row does not.
        if (refusal && b && b.type === 'tool_result' && b.is_error && typeof b.tool_use_id === 'string') {
          const name = toolNames.get(b.tool_use_id);
          if (name && !out.denied_tools.includes(name)) out.denied_tools.push(name);
        }
      }
    }
  }
  for (const failed of bash.values()) if (failed) out.bash_failures++;
  return out;
};

// Consultations: job_id = OMC_TEAM_WORKER = <team>/<worker>, so the rows of the team are counted.
// Each consultation has a start row and an end row in the advisor journal (a cache hit has a cache row): only end rows count.
const countConsultations = (file, teamPrefix) => readJsonlRows(file)
  .filter((w) => w.type === 'end' && typeof w.job_id === 'string' && w.job_id.startsWith(teamPrefix))
  .length;

// Git binary: the test option gitBin, then OMC_PROVIDER_TASK_GIT_BIN, then 'git'.
const git = (args, cwd, env, opts) => {
  try {
    const r = spawnSync(opts?.gitBin || env.OMC_PROVIDER_TASK_GIT_BIN || 'git', args, { cwd, encoding: 'utf8', env });
    return { code: r.status, out: (r.stdout || '').trim() };
  } catch { return { code: null, out: '' }; }
};

// " 3 files changed, 120 insertions(+), 40 deletions(-)" -> numbers; no file paths.
const parseShortstat = (text) => {
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(text || '');
  return m ? { files: Number(m[1]), added: Number(m[2] ?? 0), removed: Number(m[3] ?? 0) } : null;
};
// Branch of a worker in named mode (omc-team/<team>/<worker>), the base and the numeric diff statistics.
// Branch or repo missing: the fields stay null and there is no success_without_changes warning.
// The base is the merge-base with HEAD of the lead repo. When the lead has already merged the worker branch into HEAD
// (or OMC_TEAMS_AUTO_MERGE did), the branch tip is an ancestor of HEAD and merge-base returns that tip, so the diff
// would be empty despite committed work. The worktree baseCommit recorded when ensureWorkerWorktree created the branch
// is the base when present: it also covers a partially integrated branch (only an intermediate tip merged, so the
// merge-base is that tip and the unmerged suffix can be empty) and a lead commit between the task-start snapshot and
// worktree creation (the branch is created from that newer HEAD, so start_sha would count the lead commit as worker
// work). When the worker branch incorporates a newer leader tip (merge-base -h: is-ancestor; rebased or merged), the
// newest first-parent ancestor of the branch on HEAD is the base instead, so inherited leader changes are excluded.
// Only with the worktree metadata; without it the previous fallbacks stay: the verified task-start SHA when the branch
// is an ancestor of HEAD, then the merge-base with HEAD.
const SHA_RE = /^[0-9a-f]{40,}$/;
const sanitizeName = (name) => String(name).replace(/[^a-zA-Z0-9-]/g, '');
const ancestry = (ancestor, descendant, cwd, env, opts) => {
  const r = git(['merge-base', '--is-ancestor', ancestor, descendant], cwd, env, opts);
  return r.code === 0 ? true : (r.code === 1 ? false : null);
};
const isAncestor = (ancestor, descendant, cwd, env, opts) => ancestry(ancestor, descendant, cwd, env, opts) === true;
// The home directory as OMC reads it: USERPROFILE on win32 (Git Bash sets HOME to a POSIX path there), HOME elsewhere; os.homedir() when the variable is unset.
const userHome = (env) => (process.platform === 'win32' ? env.USERPROFILE || homedir() : env.HOME || homedir());
// Mirrors findWorkspaceRoot of src/lib/worktree-paths.ts: the home directory is tested before the marker, by real path (on Windows without case or slash kind).
const realDirectory = (path) => { try { return realpathSync.native(resolve(path)); } catch { return resolve(path); } };
const sameRealDirectory = (left, right) => {
  if (process.platform !== 'win32') return left === right;
  const fold = (path) => path.replaceAll('/', '\\').toLowerCase();
  return fold(left) === fold(right);
};
const findWorkspaceRoot = (startDir, env) => {
  if (env.OMC_DISABLE_MULTIREPO === '1') return null;
  let current;
  try { current = resolve(startDir); } catch { return null; }
  const home = realDirectory(userHome(env));
  let cursor = current;
  while (true) {
    if (sameRealDirectory(realDirectory(cursor), home)) break;
    if (existsSync(join(cursor, '.omc-workspace'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
};
// Mirror readRegularFile in src/lib/worktree-paths.ts: a FIFO/device/directory marker is refused without blocking.
const readRegularText = (path) => {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0));
  try {
    if (!fstatSync(fd).isFile()) {
      const error = new Error(`${path} is not a regular file`);
      error.code = 'ENOTREG';
      throw error;
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
};
const workspaceId = (workspaceRoot) => {
  try {
    const raw = readRegularText(join(workspaceRoot, '.omc-workspace')).trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.id === 'string' && parsed.id.trim()) return parsed.id.trim();
  } catch { /* no id */ }
  return null;
};
// The git common directory of a checkout as an absolute path, or null when git cannot say. The first call asks for
// --path-format=absolute. Git before 2.31 does not know that flag: it echoes it and prints the path relative to the checkout.
// A reply that echoes the flag or has more than one line, and a failed call, are asked again without the flag and resolved
// against the checkout (as gitCommonDirOf in scripts/lib/state-root.mjs does).
const commonGitDir = (checkout, env, opts) => {
  const absolute = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], checkout, env, opts);
  if (absolute.code === 0 && absolute.out && !absolute.out.includes('--path-format') && !absolute.out.includes('\n')) return absolute.out;
  const plain = git(['rev-parse', '--git-common-dir'], checkout, env, opts);
  if (plain.code !== 0 || !plain.out || plain.out.includes('\n')) return null;
  return resolve(checkout, plain.out);
};
// Mirrors getProjectIdentifier of src/lib/worktree-paths.ts for the centralized OMC_STATE_DIR root. `root` is the git top level
// (getGitTopLevel), as the caller gives it; the workspace branch does not use it.
const projectIdentifier = (root, workspaceRoot, env, opts) => {
  if (workspaceRoot) {
    const id = workspaceId(workspaceRoot);
    if (id) {
      const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
      return `${safeId}-${createHash('sha256').update(safeId).digest('hex').slice(0, 16)}`;
    }
    const hash = createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 16);
    return `${basename(workspaceRoot).replace(/[^a-zA-Z0-9_-]/g, '_')}-${hash}`;
  }
  let remoteUrl = '';
  const remote = git(['remote', 'get-url', 'origin'], root, env, opts);
  if (remote.code === 0) remoteUrl = remote.out;
  // The physical common dir with forward slashes: the form the identifier hashes.
  let primaryRoot = root;
  const commonDir = (() => {
    const dir = commonGitDir(root, env, opts);
    if (!dir) return null;
    try { return realpathSync(dir).replace(/\\/g, '/'); } catch { return null; }
  })();
  if (commonDir) {
    const isSubmodule = commonDir.includes('/.git/modules/');
    if (basename(commonDir) === '.git' && !isSubmodule) {
      const resolved = dirname(commonDir);
      if (resolved && resolved !== root) primaryRoot = resolved;
    }
  }
  const source = remoteUrl || primaryRoot;
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return `${basename(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, '_')}-${hash}`;
};
// Mirrors isSensitiveStateLocation of src/lib/worktree-paths.ts: state is not anchored at $HOME, hidden or sensitive
// directories, filesystem roots or the temp/system roots.
const SENSITIVE_DIR_BASENAMES = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.gcloud', '.kube', 'ssh', '.pki', '.config', '.claude', '.claude.json', '.codex', '.gemini', '.cursor', '.vscode', '.ollama', '.docker', '.npm', '.cache', '.local', 'desktop', 'documents', 'downloads', 'pictures', 'photos', 'music', 'movies', 'videos', 'public', 'library']);
const isFilesystemRoot = (dir) => dirname(dir) === dir;
const isWithinPath = (ancestor, candidate) => {
  const rel = relative(ancestor, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};
const sensitiveAbsoluteRoots = () => {
  const roots = [];
  try { roots.push(resolve(tmpdir())); } catch { /* no temp root */ }
  if (process.platform === 'win32') {
    let home = null;
    try { home = resolve(homedir()); } catch { /* no home */ }
    roots.push('C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData');
    const drive = home && /^[a-zA-Z]:/.exec(home)?.[0];
    if (drive) roots.push(`${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`, `${drive}\\ProgramData`);
  } else {
    roots.push('/var', '/usr', '/etc', '/opt', '/private/var');
  }
  return roots;
};
const isSensitiveStateLocation = (dir, env) => {
  let candidate;
  try {
    candidate = resolve(dir);
    try { candidate = realpathSync(candidate); } catch { /* lexical */ }
  } catch { return true; }
  const home = (() => { try { const p = resolve(userHome(env)); try { return realpathSync(p); } catch { return p; } } catch { return null; } })();
  let cursor = candidate;
  for (;;) {
    const name = basename(cursor);
    const lowerName = name.toLowerCase();
    if (home && cursor === candidate && (cursor === home || (process.platform === 'win32' && cursor.toLowerCase() === home.toLowerCase()))) return true;
    if (name.startsWith('.') && name !== '.omc') return true;
    if (SENSITIVE_DIR_BASENAMES.has(lowerName)) return true;
    if (isFilesystemRoot(cursor)) break;
    cursor = dirname(cursor);
  }
  if (candidate === '/tmp' || candidate === '/private/tmp') return true;
  if (isFilesystemRoot(candidate)) return true;
  return sensitiveAbsoluteRoots().some((root) => {
    const normalizedCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    let canonicalRoot = root;
    try { canonicalRoot = realpathSync(root); } catch { /* missing roots retain lexical protection */ }
    const normalizedRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
    return normalizedCandidate === normalizedRoot || isWithinPath(normalizedRoot, normalizedCandidate);
  });
};
// Canonical .omc root of getOmcRoot() in src/lib/worktree-paths.ts: physical cwd, OMC_STATE_DIR selects the
// centralized project root (never local .omc), else an accepted workspace marker, else the outermost superproject of
// the task cwd, else the cwd (or the home .omc anchor for a non-git cwd).
const omcRootFor = (cwd, env, opts) => {
  let root;
  try { root = realpathSync(resolve(cwd)); } catch { root = resolve(cwd); }
  if (env.OMC_STATE_DIR) {
    const workspaceRoot = findWorkspaceRoot(root, env);
    let gitTop = null;
    if (!workspaceRoot) {
      const top = git(['rev-parse', '--show-toplevel'], root, env, opts);
      if (top.code === 0 && top.out) gitTop = top.out;
    }
    const id = !gitTop && !workspaceRoot ? 'non-git' : projectIdentifier(gitTop ?? root, workspaceRoot, env, opts);
    const customDir = isAbsolute(env.OMC_STATE_DIR) ? env.OMC_STATE_DIR : join(root, env.OMC_STATE_DIR);
    return join(customDir, id);
  }
  const workspaceRoot = findWorkspaceRoot(root, env);
  if (workspaceRoot && !isSensitiveStateLocation(workspaceRoot, env)) return join(workspaceRoot, '.omc');
  // resolveStateAnchorRoot(worktreeRoot): the outermost superproject of cwd, else cwd.
  let probe = root;
  let outer = null;
  for (let depth = 0; depth < 32; depth++) {
    const superTop = git(['rev-parse', '--show-superproject-working-tree'], probe, env, opts);
    if (superTop.code !== 0 || !superTop.out) break;
    outer = superTop.out;
    probe = superTop.out;
  }
  const anchor = outer || root;
  const top = git(['rev-parse', '--show-toplevel'], anchor, env, opts);
  if (top.code !== 0 || !top.out) {
    const home = resolve(userHome(env));
    try { return join(realpathSync(home), '.omc'); } catch { return join(home, '.omc'); }
  }
  return join(anchor, '.omc');
};
// Actual base of a worker branch from the team worktree metadata (worktrees.json, state/team or legacy team-bridge)
// at the canonical root. Only a valid commit that is an ancestor of the branch is accepted.
const worktreeBaseCommit = (team, worker, branch, cwd, env, opts) => {
  const safeTeam = sanitizeName(team);
  if (!safeTeam) return null;
  const omcRoot = omcRootFor(cwd, env, opts);
  const files = [join(omcRoot, 'state', 'team', safeTeam, 'worktrees.json'), join(omcRoot, 'state', 'team-bridge', safeTeam, 'worktrees.json')];
  for (const file of files) {
    let entries;
    try { entries = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.workerName !== worker) continue;
      const base = typeof entry.baseCommit === 'string' && SHA_RE.test(entry.baseCommit) ? entry.baseCommit : null;
      if (!base) continue;
      const verified = git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], cwd, env, opts);
      if (verified.code !== 0 || verified.out !== base) continue;
      if (!isAncestor(base, branch, cwd, env, opts)) continue;
      return base;
    }
  }
  return null;
};
// Newest commit on the first-parent history of HEAD that is an ancestor of branch (the leader state the worker
// branch contains). null when it cannot be determined. A merge of a worker branch (--no-ff) has the previous leader
// state as first parent, so a merged worker commit is not mistaken for a leader tip.
const firstParentBase = (branch, cwd, env, opts) => {
  const r = git(['rev-list', '--first-parent', 'HEAD', '--not', branch], cwd, env, opts);
  if (r.code !== 0) return null;
  const commits = r.out.split(/\s+/).filter(Boolean);
  if (commits.length === 0) {
    const head = git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd, env, opts);
    return head.code === 0 && SHA_RE.test(head.out) && isAncestor(head.out, branch, cwd, env, opts) ? head.out : null;
  }
  const oldest = commits[commits.length - 1];
  if (!SHA_RE.test(oldest)) return null;
  const parent = git(['rev-parse', '--verify', '--quiet', `${oldest}^1`], cwd, env, opts);
  if (parent.code !== 0 || !SHA_RE.test(parent.out)) return null;
  return isAncestor(parent.out, branch, cwd, env, opts) ? parent.out : null;
};
const branchReflogEntries = (branch, cwd, env, opts, limit = 200) => {
  const r = git(['reflog', 'show', '--date=unix', '--format=%H%x00%gD%x00%gs', '-n', String(limit), `refs/heads/${branch}`], cwd, env, opts);
  if (r.code !== 0) return null;
  const entries = r.out.split('\n').filter(Boolean).map((line) => {
    const [sha, selector = '', subject = ''] = line.split('\u0000');
    const at = /@\{(\d+)\}$/.exec(selector);
    return { sha, subject, at: at ? Number(at[1]) : null };
  });
  return entries.length > 0 ? entries : null;
};
const currentBranchName = (cwd, env, opts) => {
  const r = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd, env, opts);
  return r.code === 0 && r.out ? r.out : null;
};
const isLeaderSyncMergeSubject = (subject, leader) => Boolean(leader) && [`merge ${leader}:`, `merge refs/heads/${leader}:`, `merge origin/${leader}:`, `merge remotes/origin/${leader}:`].some((prefix) => subject.startsWith(prefix));
// The ref a `pull [<opts>] <remote> [<refspec>]` reflog subject names (before the outcome colon).
const pullSourceRef = (subject) => {
  const colon = subject.lastIndexOf(':');
  return (colon > 0 ? subject.slice(0, colon) : subject).trim().split(/\s+/).pop() || '';
};
// The ref a `merge [<commit>...]` reflog subject names (before the outcome colon).
const mergeSourceRef = (subject) => {
  const m = /^merge ([^:]+):/.exec(subject);
  return m ? m[1].trim() : '';
};
// A pull whose source is the leader branch itself or one of its verified remote-tracking refs. A feature branch named
// `feature/main` is not a leader sync merely because it ends in the leader name.
const isLeaderSyncPullSubject = (subject, leader, cwd, env, opts) => {
  if (!leader || !/^pull /.test(subject)) return false;
  const ref = pullSourceRef(subject);
  if (ref === leader || ref === `refs/heads/${leader}`) return true;
  if (!ref) return false;
  const remotes = git(['remote'], cwd, env, opts);
  if (remotes.code !== 0) return false;
  return remotes.out.split(/\s+/).filter(Boolean).some((remote) => {
    if (ref !== `${remote}/${leader}` && ref !== `remotes/${remote}/${leader}` && ref !== `refs/remotes/${remote}/${leader}`) return false;
    const verified = git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${leader}`], cwd, env, opts);
    return verified.code === 0;
  });
};
const leaderReflogEntries = (leader, cwd, env, opts) => (leader ? branchReflogEntries(leader, cwd, env, opts) : null);
const leaderStateContains = (sha, state, cwd, env, opts) => Boolean(state) && SHA_RE.test(state.sha) && (state.sha === sha || isAncestor(sha, state.sha, cwd, env, opts));
const isCommitActionSubject = (subject) => /^(commit( \(amend\)| \(cherry-pick\)| \(revert\))?|cherry-pick|revert|am):/.test(subject);
const sameWorkerRef = (ref, workerBranch) => Boolean(workerBranch) && (ref === workerBranch || ref === `refs/heads/${workerBranch}` || ref === `origin/${workerBranch}` || ref === `remotes/origin/${workerBranch}` || ref === `refs/remotes/origin/${workerBranch}`);
// Whether a leader reflog state was introduced by importing this worker branch (by name, by a fast-forward to a commit
// contained in it, or by a deferred merge of it). Such a state is worker provenance, not leader history.
const leaderEntryImportsWorker = (entry, cwd, env, opts, ctx = {}) => {
  const workerBranch = ctx.workerBranch || ctx.branch;
  if (!entry || !workerBranch) return false;
  const subject = entry.subject;
  const ref = /^merge /.test(subject) ? mergeSourceRef(subject) : (/^pull /.test(subject) ? pullSourceRef(subject) : '');
  if (sameWorkerRef(ref, workerBranch)) return true;
  if (isCommitActionSubject(subject)) return false;
  if (/Fast-forward/i.test(subject) && ctx.branchTip && isAncestor(entry.sha, ctx.branchTip, cwd, env, opts)) return true;
  if ((/^commit \(merge\):/.test(subject) || /Merge made by/i.test(subject)) && ctx.branchTip) {
    const imported = pullImportedCommit(entry.sha, cwd, env, opts);
    if (imported && isAncestor(imported, ctx.branchTip, cwd, env, opts)) return true;
  }
  return false;
};
// Leader provenance at the import event: the oldest recorded leader state containing sha must not be an import of this
// worker branch, and it must not have been recorded after the worker action. Later leader ancestry (for example a
// fast-forward to the worker branch) must not retroactively turn worker work into inherited leader history.
const isLeaderStateBefore = (sha, leader, cwd, env, opts, ctx = {}) => {
  if (!SHA_RE.test(sha)) return false;
  const entries = leaderReflogEntries(leader, cwd, env, opts);
  if (!entries) return false;
  // A task read from the worker branch itself cannot identify the leader branch by name; preserve the established
  // fallback that an older state of the current branch was inherited before the newest integration.
  const workerBranch = ctx.workerBranch || ctx.branch;
  if (workerBranch && leader === workerBranch) return entries.slice(1).some((state) => leaderStateContains(sha, state, cwd, env, opts));
  let introduction = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (leaderStateContains(sha, entries[i], cwd, env, opts)) { introduction = entries[i]; break; }
  }
  if (!introduction) return false;
  if (leaderEntryImportsWorker(introduction, cwd, env, opts, ctx)) return false;
  if (ctx.at != null && introduction.at != null && introduction.at > ctx.at) return false;
  return true;
};
// A leader import is a merge whose imported parent is the leader state at integration (the tip before the leader moved to
// mergeSha, or any earlier leader commit) and whose tree adds nothing to that parent: a worker that edits before
// finalizing a `--no-commit` merge still contributes.
const isLeaderImportMerge = (sha, mergeSha, leader, cwd, env, opts) => {
  if (!leader || !SHA_RE.test(sha)) return false;
  const r = git(['reflog', 'show', '--format=%H', `refs/heads/${leader}`], cwd, env, opts);
  if (r.code !== 0) return false;
  const shas = r.out.split(/\s+/).filter(Boolean);
  const idx = shas.indexOf(mergeSha);
  if (idx < 0 || idx + 1 >= shas.length) return false;
  const parents = git(['rev-list', '--parents', '-n', '1', sha], cwd, env, opts);
  if (parents.code !== 0) return false;
  const imported = parents.out.split(/\s+/).filter(Boolean)[2];
  if (!imported || !isAncestor(imported, shas[idx + 1], cwd, env, opts)) return false;
  return git(['diff', '--quiet', '--no-relative', '--ignore-submodules=none', imported, sha], cwd, env, opts).code === 0;
};
// A rewritten branch tip: `git rebase` and `git pull --rebase` both record `... (finish): refs/heads/<branch> onto <sha>`.
const REWRITE_REFLOG_RE = /^(rebase \(finish\)|pull .*\(finish\)):/;
// A non-rebasing pull: `pull <opts> <remote> <ref>: Fast-forward` or `...: Merge made by the 'ort' strategy.`
const isPullAction = (subject) => /^pull /.test(subject) && !REWRITE_REFLOG_RE.test(subject);
// The parent a pull merge imported from the other branch (the second parent of the merge commit).
const pullImportedCommit = (sha, cwd, env, opts) => {
  if (!SHA_RE.test(sha)) return null;
  const r = git(['rev-list', '--parents', '-n', '1', sha], cwd, env, opts);
  if (r.code !== 0) return null;
  return r.out.split(/\s+/).filter(Boolean)[2] || null;
};
// A merge or pull that only brought the leader state in (a fast-forward to leader history, a sync by name, an import
// proven by the leader's reflog or imported parent) keeps the worker history on its first parent, so a chain step
// through it lands on the pre-merge worker tip. The fast-forward wording belongs to merge/pull actions only: in
// `commit (merge): <message>` the rest is the user's message.
const isInheritedMergeReflogEntry = (sha, subject, leader, mergeSha, cwd, env, opts, ctx = {}) => {
  const pullAction = isPullAction(subject);
  const mergeAction = /^merge /.test(subject);
  if (!/^(merge |commit \(merge\):)/.test(subject) && !pullAction) return false;
  if (mergeAction || pullAction) {
    if (/Already up to date/i.test(subject)) return true;
    if (/Fast-forward/i.test(subject)) {
      if (isLeaderSyncMergeSubject(subject, leader) || isLeaderSyncPullSubject(subject, leader, cwd, env, opts)) return true;
      return isLeaderStateBefore(sha, leader, cwd, env, opts, ctx);
    }
  }
  if (mergeAction && isLeaderSyncMergeSubject(subject, leader)) return true;
  if (pullAction) {
    const imported = pullImportedCommit(sha, cwd, env, opts);
    return (Boolean(imported) && isLeaderStateBefore(imported, leader, cwd, env, opts, ctx)) || isLeaderSyncPullSubject(subject, leader, cwd, env, opts);
  }
  return isLeaderImportMerge(sha, mergeSha, leader, cwd, env, opts);
};
const isWorkerMergeReflogEntry = (sha, subject, leader, mergeSha, cwd, env, opts, ctx = {}) => (/^(merge |commit \(merge\):)/.test(subject) || isPullAction(subject)) && !isInheritedMergeReflogEntry(sha, subject, leader, mergeSha, cwd, env, opts, ctx);
const isDirectWorkerReflogEntry = (sha, subject, leader, mergeSha, cwd, env, opts, ctx = {}) => /^(commit( \(amend\)| \(cherry-pick\)| \(revert\))?|cherry-pick|revert|am):/.test(subject) || isWorkerMergeReflogEntry(sha, subject, leader, mergeSha, cwd, env, opts, ctx);
// `rebase (finish)` re-points the branch at a rewritten tip and refers back to the pre-rebase tip, which can be another
// `rebase (finish)` or an inherited leader merge after consecutive rewrites: follow the chain to the entry that created
// the rewritten commits. A `reset:` before the rewrite keeps the target commit's own provenance (only the commits above
// it were discarded).
const isWorkerReflogEntry = (entries, index, leader, mergeSha, cwd, env, opts, ctx = {}) => {
  const entry = entries[index];
  if (!entry) return false;
  const entryCtx = { ...ctx, at: entry.at };
  if (isDirectWorkerReflogEntry(entry.sha, entry.subject, leader, mergeSha, cwd, env, opts, entryCtx)) return true;
  if (REWRITE_REFLOG_RE.test(entry.subject)) {
    const onto = rewriteTarget(entry.subject);
    // A rebase that skipped every conflicting commit leaves the tip at its inherited target: ownership of the
    // discarded attempt must not propagate.
    if (onto && entry.sha === onto) return false;
    return isWorkerReflogEntry(entries, index + 1, leader, mergeSha, cwd, env, opts, ctx);
  }
  if (isInheritedMergeReflogEntry(entry.sha, entry.subject, leader, mergeSha, cwd, env, opts, entryCtx)) return isWorkerReflogEntry(entries, index + 1, leader, mergeSha, cwd, env, opts, ctx);
  if (/^reset: /.test(entry.subject)) {
    const target = entries.findIndex((e, i) => i > index && e.sha === entry.sha);
    return target > index && isWorkerReflogEntry(entries, target, leader, mergeSha, cwd, env, opts, ctx);
  }
  return false;
};
// The range a rewrite replayed onto its target (target..rewritten tip): commits inside it are worker content even when
// the reflog records only the rewritten tip (the leader may integrate one interior commit of the range).
const rewriteTarget = (subject) => {
  const m = REWRITE_REFLOG_RE.test(subject) && / onto ([0-9a-f]{40})$/.exec(subject);
  return m ? m[1] : null;
};
const withinWorkerRewrite = (sha, entries, leader, tip, cwd, env, opts, ctx = {}) => entries.some((entry, i) => {
  const onto = rewriteTarget(entry.subject);
  return Boolean(onto) && sha !== onto && isWorkerReflogEntry(entries, i, leader, tip, cwd, env, opts, ctx) && isAncestor(onto, sha, cwd, env, opts) && isAncestor(sha, entry.sha, cwd, env, opts);
});
// The commit range a branch reflog entry contributed to the worker branch: everything after the previous recorded branch
// state through the entry tip. A feature fast-forward therefore covers the whole imported feature history, not only the
// final tip that the reflog records.
const workerContributionRange = (entries, index, leader, tip, cwd, env, opts, ctx = {}) => {
  const entry = entries[index];
  if (!entry || !SHA_RE.test(entry.sha) || REWRITE_REFLOG_RE.test(entry.subject)) return null;
  const entryCtx = { ...ctx, at: entry.at };
  if (!isDirectWorkerReflogEntry(entry.sha, entry.subject, leader, tip, cwd, env, opts, entryCtx)) return null;
  const previous = entries[index + 1]?.sha;
  if (!SHA_RE.test(previous) || previous === entry.sha) return null;
  return { from: previous, to: entry.sha };
};
const withinWorkerContribution = (sha, entries, leader, tip, cwd, env, opts, ctx = {}) => entries.some((entry, i) => {
  const range = workerContributionRange(entries, i, leader, tip, cwd, env, opts, ctx);
  if (!range || sha === range.from) return false;
  if (!isAncestor(range.from, sha, cwd, env, opts) || !isAncestor(sha, range.to, cwd, env, opts)) return false;
  // A leader commit inside an imported range was inherited at import time, not worker work.
  return !isLeaderStateBefore(sha, leader, cwd, env, opts, { ...ctx, at: entry.at });
});
const boundaryIncludesWorkerCommits = (boundary, branch, branchTip, wtBase, cwd, env, opts) => {
  const entries = branchReflogEntries(branch, cwd, env, opts);
  if (entries) {
    const leader = currentBranchName(cwd, env, opts);
    const ctx = { branch, branchTip, wtBase };
    const provenance = entries.some(({ sha }, index) => SHA_RE.test(sha) && isWorkerReflogEntry(entries, index, leader, boundary, cwd, env, opts, { ...ctx, at: entries[index].at }) && isAncestor(sha, boundary, cwd, env, opts) && !isAncestor(sha, wtBase, cwd, env, opts));
    return provenance || withinWorkerContribution(boundary, entries, leader, branchTip, cwd, env, opts, ctx) || (SHA_RE.test(boundary) && withinWorkerRewrite(boundary, entries, leader, branchTip, cwd, env, opts, ctx));
  }
  const r = git(['rev-list', '--parents', '-n', '1', boundary], cwd, env, opts);
  if (r.code !== 0) return false;
  const parts = r.out.split(/\s+/).filter(Boolean);
  for (let i = 2; i < parts.length; i++) {
    if (isAncestor(parts[i], branch, cwd, env, opts) && !isAncestor(parts[i], wtBase, cwd, env, opts)) return true;
  }
  return false;
};
const branchTipInheritedFromLeader = (branch, branchTip, cwd, env, opts) => {
  const entries = branchReflogEntries(branch, cwd, env, opts);
  if (!entries || entries[0].sha !== branchTip) return false;
  const leader = currentBranchName(cwd, env, opts);
  const ctx = { branch, branchTip };
  if (REWRITE_REFLOG_RE.test(entries[0].subject)) return !isWorkerReflogEntry(entries, 0, leader, branchTip, cwd, env, opts, ctx);
  if (/^(merge |pull )/.test(entries[0].subject)) return isInheritedMergeReflogEntry(entries[0].sha, entries[0].subject, leader, branchTip, cwd, env, opts, { ...ctx, at: entries[0].at });
  if (/^commit \(merge\):/.test(entries[0].subject)) return isLeaderImportMerge(entries[0].sha, branchTip, leader, cwd, env, opts);
  return /^(reset:|branch:|pull |checkout: removing)/.test(entries[0].subject);
};
// The leader state a worker history was replayed onto (`rebase (finish): refs/heads/<branch> onto <sha>`). After a rewrite
// the worker's contribution starts at that target, not at the pre-rebase worktree base: the leader commits the rebase
// carried over are not worker changes. A target the branch itself created (a rebase of a suffix onto the worker's own
// commit) is no leader state. null when the branch was not rebased onto a newer leader commit.
const rebaseTargetBase = (branch, wtBase, branchTip, cwd, env, opts) => {
  const entries = branchReflogEntries(branch, cwd, env, opts);
  const entry = entries && entries.find(({ subject }) => REWRITE_REFLOG_RE.test(subject));
  const m = entry && / onto ([0-9a-f]{40})$/.exec(entry.subject);
  if (!m || m[1] === wtBase) return null;
  const leader = currentBranchName(cwd, env, opts);
  const ctx = { branch, branchTip, wtBase };
  if (entries.some(({ sha }, i) => sha === m[1] && isDirectWorkerReflogEntry(sha, entries[i].subject, leader, branchTip, cwd, env, opts, { ...ctx, at: entries[i].at }))
    || withinWorkerContribution(m[1], entries, leader, branchTip, cwd, env, opts, ctx)
    || withinWorkerRewrite(m[1], entries, leader, branchTip, cwd, env, opts, ctx)) return null;
  return isAncestor(wtBase, m[1], cwd, env, opts) && isAncestor(m[1], branchTip, cwd, env, opts) ? m[1] : null;
};
// The leader state the branch contains: the newest commit on HEAD's first-parent history that the branch contains,
// skipping the worker tip and worker-owned/integration commits. A worker that fast-forwarded to a newer leader tip
// (including a leader merge commit) and then committed its work is measured from there; the leader's integration merge
// is worker-owned and skipped, so a later leader commit does not move the baseline. null when nothing newer than wtBase is found.
const inheritedBaseline = (branch, wtBase, branchTip, cwd, env, opts) => {
  const r = git(['rev-list', '--first-parent', 'HEAD'], cwd, env, opts);
  if (r.code !== 0) return null;
  const entries = branchReflogEntries(branch, cwd, env, opts);
  const leader = currentBranchName(cwd, env, opts);
  const ctx = { branch, branchTip, wtBase };
  // Ownership of the sync tip itself, not merely its ancestry: an inherited leader sync tip is a leader baseline even
  // when earlier worker commits are reachable below it.
  const workerOwned = (sha) => Boolean(entries) && (
    entries.some((entry) => entry.sha === sha && isDirectWorkerReflogEntry(entry.sha, entry.subject, leader, branchTip, cwd, env, opts, { ...ctx, at: entry.at }))
    || withinWorkerContribution(sha, entries, leader, branchTip, cwd, env, opts, ctx)
    || withinWorkerRewrite(sha, entries, leader, branchTip, cwd, env, opts, ctx));
  // A merge on HEAD's first-parent history is a valid baseline only when it is a leader merge: a worker/integration
  // merge has a worker-owned non-first parent (or cannot be classified without readable reflog provenance).
  const integrationMerge = (sha) => {
    const rParents = git(['rev-list', '--parents', '-n', '1', sha], cwd, env, opts);
    if (rParents.code !== 0) return true;
    const parents = rParents.out.split(/\s+/).filter(Boolean);
    if (parents.length <= 2) return false;
    if (!entries) return true;
    return parents.slice(2).some((parent) => withinWorkerContribution(parent, entries, leader, branchTip, cwd, env, opts, ctx)
      || withinWorkerRewrite(parent, entries, leader, branchTip, cwd, env, opts, ctx)
      || entries.some((entry) => entry.sha === parent && isDirectWorkerReflogEntry(entry.sha, entry.subject, leader, branchTip, cwd, env, opts, { ...ctx, at: entry.at })));
  };
  for (const sha of r.out.split(/\s+/).filter(Boolean)) {
    if (!SHA_RE.test(sha) || sha === branchTip || workerOwned(sha) || integrationMerge(sha)) continue;
    if (!isAncestor(sha, branch, cwd, env, opts)) continue;
    return isAncestor(sha, wtBase, cwd, env, opts) ? null : sha;
  }
  return null;
};
// The newer of the validated rebase target and the inherited leader baseline: after a rebase onto an older leader tip and
// a later fast-forward to a newer one, the newer state is where the worker's work starts.
const inheritedBase = (branch, wtBase, branchTip, cwd, env, opts) => {
  const target = rebaseTargetBase(branch, wtBase, branchTip, cwd, env, opts);
  const baseline = inheritedBaseline(branch, wtBase, branchTip, cwd, env, opts);
  if (!target) return baseline;
  if (!baseline) return target;
  const order = ancestry(target, baseline, cwd, env, opts);
  // A failed ordering probe cannot select the older target: keep the inherited leader baseline.
  return order === null ? baseline : (order ? baseline : target);
};
const gitPart = (team, worker, cwd, status, env, opts, startSha) => {
  const out = { branch: null, base_sha: null, files_changed: null, added: null, removed: null, success_without_changes: false };
  if (opts?.git === false || !worker || !cwd) return out;
  const branch = `omc-team/${team}/${worker}`;
  const branchRev = git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], cwd, env, opts);
  if (branchRev.code !== 0) return out;
  const branchTip = SHA_RE.test(branchRev.out) ? branchRev.out : null;
  out.branch = branch;
  const wtBase = worktreeBaseCommit(team, worker, branch, cwd, env, opts);
  let baseSha = null;
  if (wtBase) {
    const boundary = firstParentBase(branch, cwd, env, opts);
    if (boundary && wtBase !== boundary) {
      if (boundary === branchTip) {
        const workerCommits = boundaryIncludesWorkerCommits(boundary, branch, branchTip, wtBase, cwd, env, opts);
        baseSha = !workerCommits && branchTipInheritedFromLeader(branch, branchTip, cwd, env, opts)
          ? boundary
          : (workerCommits && inheritedBase(branch, wtBase, branchTip, cwd, env, opts)) || wtBase;
      } else if (isAncestor(wtBase, boundary, cwd, env, opts)) {
        baseSha = boundaryIncludesWorkerCommits(boundary, branch, branchTip, wtBase, cwd, env, opts)
          ? inheritedBase(branch, wtBase, branchTip, cwd, env, opts) || wtBase
          : boundary;
      } else if (isAncestor(boundary, wtBase, cwd, env, opts)) baseSha = wtBase;
      else baseSha = boundary;
    } else baseSha = wtBase;
  } else {
    const start = typeof startSha === 'string' && SHA_RE.test(startSha) ? startSha : null;
    if (start && git(['merge-base', '--is-ancestor', branch, 'HEAD'], cwd, env, opts).code === 0) {
      const verified = git(['rev-parse', '--verify', '--quiet', `${start}^{commit}`], cwd, env, opts);
      if (verified.code === 0 && verified.out === start) baseSha = start;
    }
  }
  if (!baseSha) {
    const base = git(['merge-base', branch, 'HEAD'], cwd, env, opts);
    if (base.code === 0 && SHA_RE.test(base.out)) baseSha = base.out;
  }
  let diff = { code: null, out: '' };
  if (baseSha) {
    out.base_sha = baseSha.slice(0, 12);
    // --no-relative: with diff.relative=true and a task cwd in a subdirectory git would drop changes outside it and print nothing, which reads as zero work.
    // --ignore-submodules=none: with diff.ignoreSubmodules=all a gitlink change would print nothing and read as zero work.
    diff = git(['diff', '--no-relative', '--ignore-submodules=none', '--shortstat', `${baseSha}..${branch}`], cwd, env, opts);
    const stat = parseShortstat(diff.out);
    if (stat) { out.files_changed = stat.files; out.added = stat.added; out.removed = stat.removed; }
    else if (diff.code === 0 && !diff.out) { out.files_changed = 0; out.added = 0; out.removed = 0; } // git prints no shortstat for an empty diff: zero changes, not no data
  }
  // success_without_changes: status success and an empty base..branch diff (the diff worked and printed nothing)
  if (status === 'success' && diff.code === 0 && !diff.out) out.success_without_changes = true;
  return out;
};

// Redaction (mask) of every text field (also the elements of arrays).
const redactRow = (w) => {
  const out = {};
  for (const [k, v] of Object.entries(w)) {
    if (typeof v === 'string') out[k] = mask(v);
    else if (Array.isArray(v)) out[k] = v.map((x) => (typeof x === 'string' ? mask(x) : x));
    else out[k] = v;
  }
  return out;
};

const profileOf = (opts, env) => opts.profile || loadProfile(env).profile;

// Journal row for an id (the facts for provider-task result); null when there is no task file.
const taskRow = (id, opts = {}) => {
  const env = opts.env || process.env;
  const profile = profileOf(opts, env);
  const taskFile = (() => {
    try { return JSON.parse(readFileSync(statePath(profile, env, 'tasks', `${id}.json`), 'utf8')); } catch { return null; }
  })();
  if (!taskFile || typeof taskFile !== 'object') return null;
  const taskId = typeof taskFile.id === 'string' && taskFile.id ? taskFile.id : id;
  const team = typeof taskFile.team === 'string' && taskFile.team ? taskFile.team : taskSubject(taskId);
  const session = sessionOfTask(profile, env, team);
  const worker = session?.name ? (session.name.split('/').slice(1).join('/') || null) : null;
  // The presence of a transcript separates "zero counted" (a transcript exists, the counters may be 0) from "could not be determined" (no transcript: null).
  const transcriptFile = findTranscript(session?.session_id, env);
  const analysis = analyzeTranscript(transcriptFile);
  const fromTranscript = Boolean(transcriptFile);
  const startMs = Date.parse(taskFile.start);
  const endMs = (() => {
    const ts = analysis.last_ts || session?.end_ts;
    if (!ts) return null;
    const t = Date.parse(ts);
    return Number.isFinite(t) ? t : null;
  })();
  const durationS = Number.isFinite(startMs) && endMs != null ? (endMs - startMs) / 1000 : null;
  const status = taskFile.verdict && typeof taskFile.verdict.status === 'string' ? taskFile.verdict.status : null;
  const modelOrdered = session?.started_with?.model || modelId(profile, 'haiku');
  const warnings = [];
  if (durationS != null && durationS < SHORT_RUN_S) warnings.push(TASK_WARNINGS.VERY_SHORT_RUN);
  // A synthetic row alone (synthetic_turns > 0) is also a run without an answer: without it an API error at the end would not give empty_response.
  if (analysis.turns + analysis.synthetic_turns > 0 && !analysis.has_text) warnings.push(TASK_WARNINGS.EMPTY_RESPONSE);
  if (analysis.model_used) {
    const expected = modelId(profile, without1m(modelOrdered)) || modelOrdered;
    if (without1m(analysis.model_used) !== without1m(expected)) warnings.push(TASK_WARNINGS.MODEL_MISMATCH);
  }
  const windowPercent = analysis.model_used && analysis.fill_max > 0
    ? Math.round((analysis.fill_max / windowFor(profile, analysis.model_used, modelOrdered)) * 10000) / 100
    : null;
  const gitInfo = gitPart(team, worker, taskFile.cwd, status, env, opts, taskFile.start_sha);
  if (gitInfo.success_without_changes) warnings.push(TASK_WARNINGS.SUCCESS_WITHOUT_CHANGES);
  const advisorLog = env.OMC_PROVIDER_ADVISOR_LOG_FILE || statePath(profile, env, 'advisor.jsonl');
  return redactRow({
    id: taskId,
    team,
    session_id: session?.session_id ?? null,
    start: typeof taskFile.start === 'string' ? taskFile.start : null,
    duration_s: durationS == null ? null : Math.round(durationS * 1000) / 1000,
    status,
    model_ordered: modelOrdered,
    model_used: analysis.model_used,
    // Zero counted from the transcript stays zero (not null); null only without a transcript (could not be determined).
    tokens_in: fromTranscript ? analysis.tokens_in : null,
    tokens_out: fromTranscript ? analysis.tokens_out : null,
    tokens_cache: fromTranscript ? analysis.tokens_cache : null,
    window_percent: windowPercent,
    turns: fromTranscript ? analysis.turns : null,
    bash_calls: fromTranscript ? analysis.bash_calls : null,
    bash_failures: fromTranscript ? analysis.bash_failures : null,
    bash_last_code: analysis.bash_last_code,
    consultations: countConsultations(advisorLog, `${team}/`),
    warnings,
    class: session?.class ?? null,
    ...(denialNoticeOn(env) && analysis.denied_tools.length ? { denied_tools: analysis.denied_tools } : {}),
    branch: gitInfo.branch,
    base_sha: gitInfo.base_sha,
    files_changed: gitInfo.files_changed,
    added: gitInfo.added,
    removed: gitInfo.removed,
  });
};

// Appends the row to <stateDir>/tasks.jsonl at most once per id; rotation at the threshold to .1;
// OMC_PROVIDER_TASK_LOG=off disables. false = nothing written.
const writeRow = (id, opts = {}) => {
  const env = opts.env || process.env;
  if (String(env.OMC_PROVIDER_TASK_LOG || '').trim().toLowerCase() === 'off') return false;
  const profile = profileOf(opts, env);
  const row = taskRow(id, { ...opts, profile });
  if (!row) return false;
  const dir = statePath(profile, env);
  const file = join(dir, 'tasks.jsonl');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const size = (() => { try { return statSync(file).size; } catch { return 0; } })();
    const existing = size > 0 ? readFileSync(file, 'utf8') : '';
    if (existing.includes(`"id":"${id}"`)) return false;
    const threshold = Number(env.OMC_PROVIDER_TASK_LOG_ROTATE_BYTES) > 0 ? Number(env.OMC_PROVIDER_TASK_LOG_ROTATE_BYTES) : ROTATE_BYTES;
    if (size >= threshold) { try { renameSync(file, `${file}.1`); } catch { /* could not move: keep appending */ } }
    appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    return true;
  } catch { return false; }
};

// A few lines for the reviewer: model, tokens, turns, Bash and failures, consultations, warnings, branch, base, changes.
// No estimated cost, no cost comparisons with another model, no cleanup hints.
const resultHeader = (w) => {
  if (!w || typeof w !== 'object') return 'journal: no task row';
  const t = (v) => (v == null ? '?' : String(v));
  const lines = [
    `task ${t(w.id)} (${t(w.team)}): status ${t(w.status)}, time ${w.duration_s == null ? '?' : `${Math.round(w.duration_s)}s`}, turns ${t(w.turns)}`,
    `model: ordered ${t(w.model_ordered)}, used ${t(w.model_used)}, window ${w.window_percent == null ? '?' : `${w.window_percent}%`}`,
    `tokens: in ${t(w.tokens_in)}, out ${t(w.tokens_out)}, cache ${t(w.tokens_cache)}`,
    `bash: calls ${t(w.bash_calls)}, failures ${t(w.bash_failures)}, last code ${t(w.bash_last_code)}`,
    ...(Array.isArray(w.denied_tools) && w.denied_tools.length ? [`denied tools (may have been refused): ${w.denied_tools.join(', ')}`] : []),
    `consultations: ${t(w.consultations)}, warnings: ${Array.isArray(w.warnings) && w.warnings.length ? w.warnings.join(', ') : 'none'}`,
  ];
  if (w.branch) lines.push(`branch: ${w.branch}${w.base_sha ? ` (base ${w.base_sha})` : ''}`);
  if (w.files_changed != null) lines.push(`changes: ${w.files_changed} file(s), +${w.added ?? 0}/-${w.removed ?? 0} lines`);
  return mask(lines.join('\n'));
};

const usage = () => console.error('Usage: provider-task-log.cjs <id> | provider-task-log.cjs write <id>');

function main() {
  const argv = process.argv.slice(2);
  if (!argv[0]) { usage(); process.exit(EXIT.CONFIG); }
  try {
    if (argv[0] === 'write') {
      if (!argv[1]) { usage(); process.exit(EXIT.CONFIG); }
      if (!writeRow(argv[1])) { console.error('not written (no data, a second write of the same id or the switch)'); process.exit(EXIT.FAILURE); }
      process.exit(EXIT.OK);
    }
    const w = taskRow(argv[0]);
    if (!w) { console.error('no data for the given id'); process.exit(EXIT.FAILURE); }
    console.log(JSON.stringify(w));
  } catch (e) {
    if (e && e.name === 'ProfileError') { console.error(`provider-task-log: ${mask(e.message)}`); process.exit(e.exit ?? EXIT.CONFIG); }
    throw e;
  }
}

if (require.main === module) {
  // The switches of the user's settings.json go into the environment before main reads it.
  loadUserSwitches(process.env);
  main();
}
module.exports = { taskRow, writeRow, resultHeader, projectIdentifier };
