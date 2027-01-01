'use strict';
// Advisor input shaped by the worker. A question template with fields (DECISION required); the script adds the
// worktree `git diff` (and --stat), the files named in the FILES field with limits on count and bytes, embedding with
// line numbers `number<TAB>code`, trimming on whole ranges with an [OMITTED lines a-b] marker, a list `shown`
// {file: [[a,b],...]}, materials trimmed to head plus tail on whole lines, a hard input cap and component caps, path
// protection (realpath under the worktree, the credential pattern of the Bash guard) and journal metadata (input_hash
// SHA-256, size, files, shown, head, decision_chars). No network, no provider key.
// A question without the DECISION field is refused with exit code 2, status refused-missing-decision in the journal, a
// message with the template, no model call. A file over its own budget drops out whole (a marker with its name and
// size in the OMITTED section, not in the shown list). Path protection: realpath under OMC_TEAM_WORKTREE_PATH (or
// OMC_PROVIDER_FILE_ROOT, like the base of the file guard), symlinks leaving the worktree are rejected, the
// credential pattern is the one of the Bash guard (built from the configuration of the running session), the
// components .git/.claude/.omc under the worktree are refused; a rejection is exit code 2, status refused-path, no model
// call, and the file is read only after the path check passes. The caps are environment parameters (starting values,
// calibrate by measuring): OMC_PROVIDER_ADVISOR_CAP_INPUT 250 000 characters, _CAP_FILE 50 000 B per file and
// _CAP_FILES_TOTAL 200 000 B in total, _CAP_FILE_COUNT 6, _CAP_DIFF_FILE 24 000 characters, _CAP_MATERIAL_HEAD 1 800
// and _CAP_MATERIAL_TAIL 1 200 characters.
// Switch: enabled() (OMC_PROVIDER_ADVISOR_INPUT === '1'); off by default. The parameters are set by the lead or the
// worker wrapper (the Bash guard refuses setting them inline from a worker). The advisor model parameter
// (OMC_PROVIDER_ADVISOR_MODEL: opus|sonnet|fable) lives in the advisor script and the profile module; no second
// definition here.
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync, realpathSync, statSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const nodePath = require('node:path');
const { maskCredentialShapes, maskCredentialShapesExceptBearer, maskWithInstallationJwts } = require('./redact.cjs');
const { basename, join, posix: posixPath, relative, win32: win32Path } = nodePath;
const { guardConfig } = require('../provider-bash-guard.cjs');
const { pathWithin } = require('./pathform.cjs');
const { ADVISOR_STATUSES } = require('./vocab.cjs');

// Optional control token (the token parameter of buildInput): appended to the input as the line `INPUT TOKEN: <token>`
// (before the hard cap, so it survives tail trimming) and counted in the SHA-256 hash and in meta.token; the advisor
// quotes it in the first line of the answer and the parser compares it (advisor-verdict.cjs).
const enabled = (env = process.env) => env.OMC_PROVIDER_ADVISOR_INPUT === '1';

// Caps (parameters; starting values, calibrate by measuring).
function caps(env) {
  const number = (key, fallback) => { const v = Number(env[key]); return Number.isFinite(v) && v > 0 ? v : fallback; };
  return {
    input: number('OMC_PROVIDER_ADVISOR_CAP_INPUT', 250_000), // hard cap of the whole input, characters
    fileBytes: number('OMC_PROVIDER_ADVISOR_CAP_FILE', 50_000), // a named file, bytes
    filesTotalBytes: number('OMC_PROVIDER_ADVISOR_CAP_FILES_TOTAL', 200_000), // named files together, bytes
    fileCount: number('OMC_PROVIDER_ADVISOR_CAP_FILE_COUNT', 6), // limit on the number of named files
    diffFile: number('OMC_PROVIDER_ADVISOR_CAP_DIFF_FILE', 24_000), // diff of one file, characters
    materialHead: number('OMC_PROVIDER_ADVISOR_CAP_MATERIAL_HEAD', 1_800), // material: head, characters
    materialTail: number('OMC_PROVIDER_ADVISOR_CAP_MATERIAL_TAIL', 1_200), // material: tail, characters
  };
}

// The credential patterns of the Bash guard for file paths (the same function the guard uses; built from the running
// session configuration in the environment).
const credentialPatterns = (env = process.env) => guardConfig(env).fileCredentials;
// Same pattern without case: Windows and macOS file systems open `.CLAUDE.JSON` as `.claude.json`.
const caseless = (re) => (re.flags.includes('i') ? re : new RegExp(re.source, `${re.flags}i`));
// On Windows the native realpath expands 8.3 short-name aliases (ENVPRO~1.LOC) to the long on-disk name; the JS realpath
// resolves symlinks but keeps the short spelling, so sensitive-name checks would miss the long name.
const realpathFor = (platform) => (platform === 'win32' && typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync);
// Components refused under the worktree (like the file guard), compared without case on every platform: macOS and Windows
// file systems treat .GIT and .git as one directory. Key files: .env and variants (.env, .env.name), certificates and PEM
// keys (*.pem), OpenSSH keys (id_rsa and id_rsa.name), also without case. This widens the refusal of the advisor input on
// Linux too (a `Root.PEM` or a `.Claude` directory is refused there as well).
const FORBIDDEN_COMPONENTS = new Set(['.git', '.claude', '.omc']);
const KEY_NAME_PATTERN = /^\.env(\.|$)|\.pem$|^id_rsa(\.|$)/;
// Windows drops trailing dots and spaces from a name (`.git.` and `.env ` are `.git` and `.env`), so they are dropped
// before the comparison; the 8.3 short names (GIT~1) are expanded by the native realpath of win32, not here.
const trimTrailing = (name) => name.replace(/[. ]+$/, '');
const CREDENTIAL_REFUSAL = 'credential pattern (login of the host, copies of the session settings, provider key and profile files)';
const COMPONENT_REFUSAL = 'component .git, .claude or .omc (shared repository state and session configuration)';
const KEY_REFUSAL = 'key file (.env*, *.pem, id_rsa*)';
const ALIAS_REFUSAL = 'Windows alias of a protected name (a short 8.3 name such as GIT~1, or an alternate data stream such as .env::$DATA)';
// A component with `:` is an alternate data stream on NTFS, and one with `~` and a digit may be a short 8.3 name.
const NTFS_ALIAS = /~\d|:/;
const credentialRefusal = (raw, env) => (credentialPatterns(env).some((re) => caseless(re).test(raw)) ? CREDENTIAL_REFUSAL : null);
// Fold a single path component for the name comparisons: without case on every platform, without trailing dots or spaces
// everywhere (`.git.` and `.env ` name `.git` and `.env` on Windows, and the write rules refuse the same spelling on every
// platform), and on Windows without a stream suffix (`.env::$DATA` and `.env:name` name `.env`).
const foldName = (name, platform = process.platform) => {
  const lower = trimTrailing(name.toLowerCase());
  return platform === 'win32' ? lower.replace(/:.*/s, '') : lower;
};
// The refusal of a path relative to the worktree (slash-separated) by its components and file name; null when allowed.
function locationRefusal(rel, platform = process.platform) {
  if (rel.split('/').some((x) => FORBIDDEN_COMPONENTS.has(foldName(x, platform)))) return COMPONENT_REFUSAL;
  if (KEY_NAME_PATTERN.test(foldName(basename(rel), platform))) return KEY_REFUSAL;
  return null;
}
// The separators of the platform become `/`, so the rules above read one form.
const slashed = (p, pathApi) => (pathApi.sep === '/' ? p : p.split(pathApi.sep).join('/'));
// A reserve for the trimming marker, so a result with the marker added does not exceed the cap.
const MARKER_RESERVE = 64;
// OMC state under the worktree is never part of a task's diff: the gate writes its round records under .omc/state and the
// provider answers under .omc/artifacts while a review is running, and those writes must not make the diff hash stale or
// enter the reviewed input. Other .omc paths (committed project skills under .omc/skills) stay in the diff.
// The diff covers the whole repository, as `git diff` always has, whatever directory the base is: the pathspecs are anchored
// at the top (`:/`, `:(top)`), so a base in a subdirectory neither narrows the diff nor misses the repository's own .omc/state.
// The untracked files stay limited to the base directory (`.`), with the exclusions relative to it.
const OMC_STATE_EXCLUDE = [':(exclude).omc/state', ':(exclude).omc/artifacts'];
const DIFF_PATHSPEC = [':/', ':(top,exclude).omc/state', ':(top,exclude).omc/artifacts'];
const OMC_STATE_PATHS = [':(top).omc/state', ':(top).omc/artifacts'];
// The diff text is parsed by prefix, so it must not depend on the user's git configuration (external diff tools, colour,
// textconv, mnemonicPrefix or noprefix). Every `git diff` of the review passes these flags.
// A rename is shown as a deletion and an addition with their lines (--no-renames), so a file moved without a change is reviewed.
const GIT_DIFF_FORMAT = ['--no-ext-diff', '--no-color', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
// A blank context line is printed as a space, whatever diff.suppressBlankEmpty says: parseDiff keeps only rows that start with
// ' ', '+' or '-', and the line numbers depend on every context row.
const GIT_DIFF_CONFIG = ['-c', 'diff.suppressBlankEmpty=false'];

// The drive letter of a Windows path in upper case, so containment compares c: and C: as the same volume. The rest of the path
// keeps its case: a native realpath returns the on-disk casing, and case-sensitive directories can hold distinct siblings.
const driveCase = (p, platform) => (platform === 'win32' ? String(p).replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`) : p);

// Verification of the path of a named file: the credential pattern on the raw path, then realpath (symlinks resolved),
// which must lie under realpath(the base directory); the credential pattern again on the resolved path (a symlink target
// or an 8.3 alias can spell a protected name the raw form hid); the components .git/.claude/.omc under the base and the
// key names are refused without case (and without trailing dots or spaces on win32).
// Fail-closed: a path that cannot be resolved, is inaccessible or is outside the base is a refusal. Returns { real } or
// { refusal: reason }.
// pathApi is the path module of the platform (node:path by default; path.win32 in tests of the Windows rules); platform
// selects the path syntax and file-name rules (process.platform by default), so a win32 path is judged on any host.
function verifyPath(raw, base, options = {}) {
  const { realpathFn, env = process.env } = options;
  const platform = options.platform || (options.pathApi === win32Path ? 'win32' : process.platform);
  const pathApi = options.pathApi || (platform === 'win32' ? win32Path : posixPath);
  const resolveReal = realpathFn || realpathFor(platform);
  const credentials = credentialPatterns(env);
  if (credentials.some((re) => caseless(re).test(raw))) return { refusal: CREDENTIAL_REFUSAL };
  const absolute = pathApi.isAbsolute(raw) ? raw : pathApi.join(base, raw);
  let real;
  try { real = resolveReal(absolute); } catch { return { refusal: 'inaccessible (missing file, permissions or a broken symlink)' }; }
  let baseReal;
  try { baseReal = resolveReal(base); } catch { return { refusal: 'base directory inaccessible' }; }
  // Containment is separator-aware the way the platform names paths; segments compare case-sensitively (see driveCase).
  if (!pathWithin(driveCase(real, platform), driveCase(baseReal, platform), platform, { caseInsensitive: false })) return { refusal: `outside the worktree (${base})` };
  // The resolved path can spell a credential name that the raw form hid (a Windows 8.3 alias, a symlink target).
  if (credentials.some((re) => caseless(re).test(real))) return { refusal: CREDENTIAL_REFUSAL };
  const rel = pathApi.relative(baseReal, real);
  const location = locationRefusal(slashed(rel, pathApi), platform);
  if (location) return { refusal: location };
  return { real };
}

// Verification of the target of a write (generate): the target need not exist yet. Its directory must resolve, symlinks followed,
// under the real base, and the name, joined to that real directory, then passes the checks of verifyPath. The write replaces the
// entry at the name (rename), so a link at the name is replaced and never followed. Returns { real } (the path to write) or
// { refusal: reason }. Fail-closed, as verifyPath.
function verifyTarget(raw, base, { realpathFn, env = process.env, platform = process.platform } = {}) {
  const pathApi = platform === 'win32' ? win32Path : posixPath;
  const resolveReal = realpathFn || realpathFor(platform);
  const credentials = credentialPatterns(env);
  if (credentials.some((re) => caseless(re).test(raw))) return { refusal: CREDENTIAL_REFUSAL };
  const absolute = pathApi.isAbsolute(raw) ? raw : pathApi.join(base, raw);
  const lexical = pathApi.relative(base, absolute);
  if (lexical === '' || lexical === '..' || lexical.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(lexical)) {
    return { refusal: `outside the worktree (${base})` };
  }
  let baseReal;
  let parent;
  try { baseReal = resolveReal(base); } catch { return { refusal: 'base directory inaccessible' }; }
  try { parent = resolveReal(pathApi.dirname(absolute)); } catch { return { refusal: 'the directory of the target does not exist or cannot be resolved' }; }
  if (!pathWithin(driveCase(parent, platform), driveCase(baseReal, platform), platform, { caseInsensitive: false })) {
    return { refusal: `the directory of the target leads outside the worktree (${base}) through a symlink` };
  }
  const real = pathApi.join(parent, pathApi.basename(absolute));
  if (credentials.some((re) => caseless(re).test(real))) return { refusal: CREDENTIAL_REFUSAL };
  const location = locationRefusal(slashed(pathApi.relative(baseReal, real), pathApi), platform);
  return location ? { refusal: location } : { real };
}

// The refusal of a path that an answer may write: the name rules of verifyPath, for a path that may not exist yet (so there
// is no realpath). Without a realpath no Windows alias can be expanded, so 8.3 short names and alternate data streams are
// refused on every platform. rel is the slash-separated path relative to the worktree; the caller refuses symbolic links
// and paths outside it. Returns the refusal reason, or null when the path may be written.
function writeRefusal(raw, rel, env = process.env) {
  const refusal = credentialRefusal(raw, env) ?? locationRefusal(rel);
  if (refusal !== null) return refusal;
  return rel.split('/').some((x) => NTFS_ALIAS.test(x)) ? ALIAS_REFUSAL : null;
}

// Question fields: a line `NAME: text` starts a field only when NAME is one of the template fields (TEMPLATE); other
// lines such as `FAIL:` or `ERROR:` stay as content of the current field, and text before the first field (the
// prologue) goes to the QUESTION field (it does not vanish). Returns { fields: {NAME: text}, order: [NAME, ...] }.
function parseFields(text) {
  const fieldPattern = new RegExp(`^(?:${FIELD_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}):[ \\t]?(.*)$`);
  const fields = {};
  const order = [];
  const add = (name, line) => { if (!(name in fields)) { fields[name] = []; order.push(name); } fields[name].push(line); };
  let current = null;
  for (const line of String(text).split('\n')) {
    const m = fieldPattern.exec(line);
    if (m) { current = line.slice(0, line.indexOf(':')); add(current, m[1]); continue; } // name = text before the colon (the pattern has no group for it)
    if (current) fields[current].push(line);
    else add('QUESTION', line);
  }
  const done = {};
  for (const [name, lines] of Object.entries(fields)) done[name] = lines.join('\n').replace(/\s+$/, '');
  return { fields: done, order };
}

// The question template (in the refusal message and as a pattern of fields); FIELD_NAMES is the closed list of fields
// recognised by parseFields (other lines `X:` do not split the value of a field).
const TEMPLATE = [
  'DECISION: what to decide and what the worker will do differently depending on the answer',
  'TRIED: what the worker tried and why it did not work',
  'TEST TAIL: the literal tail of the output of the last test (material, trimmed to head plus tail)',
  'HYPOTHESIS: an assumption to check before the advice',
  'EVIDENCE: evidence from the repository (rg results, git log, the project rules file)',
  'FILES: files to embed, separated by a space or a comma (optional)',
].join('\n');
const FIELD_NAMES = TEMPLATE.split('\n').map((l) => l.split(':')[0]).concat(['QUESTION']);

// Non-quotable material: trimming to head plus tail with a marker, on the boundary of whole lines (not characters).
function trimMaterial(text, head, tail) {
  const s = String(text ?? '');
  if (s.length <= head + tail) return { text: s, trimmed: false };
  const lines = s.split('\n');
  const headLines = []; let used = 0; let i = 0;
  while (i < lines.length && used + lines[i].length + 1 <= head) { headLines.push(lines[i]); used += lines[i].length + 1; i++; }
  const tailLines = []; let used2 = 0; let j = lines.length - 1;
  while (j >= i && used2 + lines[j].length + 1 <= tail) { tailLines.unshift(lines[j]); used2 += lines[j].length + 1; j--; }
  const skipped = lines.length - headLines.length - tailLines.length;
  const chars = s.length - used - used2;
  const marker = `[TRIMMED: skipped ${skipped} lines (${chars} characters)]`;
  return { text: [...headLines, marker, ...tailLines].join('\n'), trimmed: true };
}

// Ranges of shown line numbers: consecutive numbers merged into [a,b].
function rangesFromNumbers(nums) {
  const result = [];
  let a = null; let b = null;
  for (const n of nums) {
    if (a === null) { a = n; b = n; continue; }
    if (n <= b) continue; // duplicate (the diff and a named file may overlap)
    if (n === b + 1) { b = n; continue; }
    result.push([a, b]); a = n; b = n;
  }
  if (a !== null) result.push([a, b]);
  return result;
}

// A path as git prints it in a diff header: a name containing a space is followed by a TAB, and a name with a quote, a
// backslash, a control character or a non-ASCII byte is C-quoted (octal escapes are UTF-8 bytes). Returns the plain name.
function gitPathName(raw) {
  const s = String(raw).replace(/\t$/, '');
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const inner = s.slice(1, -1);
  const simple = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== '\\') { bytes.push(...Buffer.from(c, 'utf8')); continue; }
    const next = inner[i + 1] ?? '';
    if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) { bytes.push(parseInt(inner.slice(i + 1, i + 4), 8)); i += 3; }
    else if (Object.hasOwn(simple, next)) { bytes.push(simple[next]); i += 1; }
    else { bytes.push(...Buffer.from(next, 'utf8')); i += 1; }
  }
  return Buffer.from(bytes).toString('utf8');
}

// The `diff --git a/<old> b/<new>` header. Git C-quotes each side on its own, so a side is either quoted or a plain path
// with its a/ or b/ prefix; a plain path with a space is matched greedily here, and the `rename to` row or the `---` and `+++`
// rows name it exactly. Returns the new name (the b side, prefix removed) or '' when the header does not match.
const DIFF_QUOTED = '"(?:[^"\\\\]|\\\\.)*"';
const DIFF_HEADER = new RegExp(`^diff --git (${DIFF_QUOTED}|a\\/.*) (${DIFF_QUOTED}|b\\/.*)$`);
function diffHeaderName(line) {
  const header = DIFF_HEADER.exec(line);
  return header ? gitPathName(header[2]).replace(/^b\//, '') : '';
}

// Parsing the output of `git diff <base>`: returns [{ file, deleted, binary, header, hunks: [{ header, oldStart, newStart, lines: [{sign, text}] }] }].
// `header` holds the rows before the first hunk (the `diff --git` row and the mode, new file and index rows): the whole content of a
// file without hunks, such as a mode-only change or an empty file.
// The `+++` headers are recognised only outside a hunk (a diff row `+++ ...` as the content of an added line does not
// replace the file name and does not vanish from the hunk), and lines starting with `\` (the no-newline marker) are
// skipped entirely: no number, no entry in shown.
function parseDiff(text) {
  const files = [];
  let current = null;
  let hunk = null;
  for (const line of String(text).split('\n')) {
    // The header names the file too, so a deletion (`+++ /dev/null`) and a rename without hunks keep their name.
    if (line.startsWith('diff --git ')) {
      current = { file: diffHeaderName(line), deleted: false, binary: false, header: [line], hunks: [] };
      files.push(current);
      hunk = null;
      continue;
    }
    if (!current) continue;
    if (hunk === null && !line.startsWith('@@ ')) current.header.push(line);
    // A quoted name carries its a/ or b/ prefix inside the quotes, so the prefix is removed after the unquoting.
    if (hunk === null && line.startsWith('--- ') && line !== '--- /dev/null' && !current.file) { current.file = gitPathName(line.slice(4)).replace(/^a\//, ''); continue; }
    if (hunk === null && line.startsWith('+++ b/')) { current.file = gitPathName(line.slice(6)); continue; }
    if (hunk === null && line === '+++ /dev/null') { current.deleted = true; continue; }
    const renamed = hunk === null ? /^(?:rename|copy) to (.*)$/.exec(line) : null;
    if (renamed) { current.file = gitPathName(renamed[1]); continue; }
    if (hunk === null && line.startsWith('+++ ')) { current.file = gitPathName(line.slice(4)).replace(/^b\//, ''); continue; }
    if (line.startsWith('Binary files ') && line.endsWith(' differ')) { current.binary = true; continue; }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) { hunk = { header: line, oldStart: Number(h[1]), newStart: Number(h[2]), lines: [] }; current.hunks.push(hunk); continue; }
    if (hunk && /^[ +\-]/.test(line)) { hunk.lines.push({ sign: line[0], text: line.slice(1) }); continue; }
    if (hunk && line.startsWith('\\')) continue; // `\ No newline at end of file`: no number and no shown entry
  }
  return files;
}

// The suffixes the builder appends to the name of a section header, by kind of section.
const SECTION_SUFFIX = {
  file: / \((?:untracked, )?\d+ lines?\)$/,
  'diff file': / \((?:deleted|trimmed to the input budget)\)$/,
};
// The file of a section header `=== <kind> <name> ===`. Without the names of the input the suffix is taken off, as it always was.
// With them, a name the input has is kept whole, so a file named `notes (deleted)` is its own file; a header that fits two of the
// input's files (`notes` deleted, `notes (deleted)` not) gives no key, so its lines are not shown to the citation check.
function sectionFile(kind, raw, files) {
  const bare = raw.replace(SECTION_SUFFIX[kind], '');
  if (!files) return bare;
  const whole = files.includes(raw);
  const stripped = bare !== raw && files.includes(bare);
  if (whole && stripped) return null;
  if (whole) return raw;
  if (stripped) return bare;
  return null;
}

// Line numbers actually present in the finished prompt (after the hard trimming): parsing the section headers
// `=== file <name> ===` and `=== diff file <name> ===` and the rows `number<TAB>`. The hard cap trims the middle of the
// prompt, so a shown list counted before trimming would name lines the advisor did not see; meta.shown counted from the
// finished prompt always matches what was embedded. `files` is the list of the input's files (see sectionFile).
function shownFromPrompt(prompt, files) {
  const map = Object.create(null); // keyed by file names from the prompt: no prototype, so a file named constructor or __proto__ is an entry of its own
  let current = null;
  for (const line of String(prompt).split('\n')) {
    const m = /^=== (file|diff file) (.+) ===$/.exec(line);
    if (m) { current = sectionFile(m[1], m[2], files); continue; }
    if (!current) continue;
    const n = /^(\d+)\t/.exec(line);
    if (n) map[current] = [...(map[current] ?? []), Number(n[1])];
  }
  return map;
}

// Embedding a named file: numbered lines `number<TAB>code`, trimming on whole lines to the character cap (the rest gets
// the marker [OMITTED lines a-b]).
function embedFile(content, capChars) {
  const cap = capChars - MARKER_RESERVE;
  const rows = String(content).split('\n');
  if (rows.at(-1) === '') rows.pop(); // the final newline is not an extra line
  const lines = []; const shown = []; let used = 0; let trimmed = false;
  for (let k = 0; k < rows.length; k++) {
    const w = rows[k].length + String(k + 1).length + 2;
    if (used + w > cap) { trimmed = true; break; }
    lines.push(`${k + 1}\t${rows[k]}`);
    shown.push(k + 1);
    used += w;
  }
  if (trimmed) lines.push(`[OMITTED lines ${(shown.at(-1) ?? 0) + 1}-${rows.length}]`);
  return { lines, shown, trimmed, lineCount: rows.length };
}

// A file without hunks (a mode-only change, an empty file, an empty deletion) has no content line in the diff. Its header rows are
// embedded and followed by a numbered row, so the file has a line that a citation can name: line 1.
function headerOnlyFile(wp) {
  return { lines: [...wp.header, '1\t[no content lines in the diff]'], shownNumbers: [1], trimmed: false };
}

// Embedding the diff of one file: hunk headers, numbered lines of the new file (`number<TAB>+code`), old lines (`-code`)
// without a number, markers for numbering gaps between hunks, trimming on whole lines to the character cap. The lines of a
// deleted file have only the old side: they carry their old numbers, so a citation can name them.
function embedDiffFile(wp, capChars) {
  if (wp.binary) return { lines: ['[binary file; content not embedded]'], shownNumbers: [], trimmed: false };
  const cap = capChars - MARKER_RESERVE;
  const lines = []; const shownNumbers = []; let used = 0; let trimmed = false;
  const lastHunk = wp.hunks.at(-1);
  let lastNumber = 0;
  if (lastHunk) { lastNumber = lastHunk.newStart; for (const l of lastHunk.lines) if (l.sign === ' ' || l.sign === '+') lastNumber++; lastNumber -= 1; }
  let previous = null;
  let first = true;
  let stop = false;
  for (const h of wp.hunks) {
    if (stop) break;
    if (!first && previous !== null && h.newStart > previous + 1) lines.push(`[OMITTED lines ${previous + 1}-${h.newStart - 1}]`);
    first = false;
    if (used + h.header.length + 1 > cap) { trimmed = true; stop = true; break; }
    lines.push(h.header);
    used += h.header.length + 1;
    let nr = wp.deleted ? h.oldStart : h.newStart;
    for (const l of h.lines) {
      const hasNumber = wp.deleted ? l.sign === '-' : l.sign === ' ' || l.sign === '+';
      const w = l.text.length + (hasNumber ? String(nr).length + 1 : 0) + 1;
      if (used + w > cap) { trimmed = true; stop = true; break; }
      if (!hasNumber) { lines.push(`-${l.text}`); used += w; continue; }
      lines.push(`${nr}\t${l.sign}${l.text}`);
      shownNumbers.push(nr);
      previous = nr;
      nr += 1;
      used += w;
    }
  }
  if (trimmed && lastNumber > 0) lines.push(`[OMITTED lines ${previous === null ? 1 : previous + 1}-${lastNumber}]`);
  return { lines, shownNumbers, trimmed };
}

// Building the full advisor input. Returns { prompt, meta } or { refused: true, status, message }.
// The token is optional (random, from the advisor script), appended before the hash.
function buildInput({ env, question, planSection, context, token }) {
  const S = caps(env);
  const { fields, order } = parseFields(question);
  const decision = String(fields.DECISION ?? '').trim();
  if (!decision) return { refused: true, status: ADVISOR_STATUSES.REFUSED_MISSING_DECISION, message: `question without the DECISION field. Template:\n${TEMPLATE}` };
  // Base of the paths: the worktree of the team worker (OMC_TEAM_WORKTREE_PATH) or OMC_PROVIDER_FILE_ROOT, like the base of the file guard.
  const base = env.OMC_TEAM_WORKTREE_PATH || env.OMC_PROVIDER_FILE_ROOT || '';
  let baseReal = null;
  try { baseReal = base ? realpathFor(process.platform)(base) : null; } catch { baseReal = null; }
  // Named files (the FILES field): paths separated by a space or a comma; verified before any read (fail-closed).
  const names = String(fields.FILES ?? '').split(/[,\s]+/).filter(Boolean);
  const named = [];
  for (const raw of names) {
    const w = base ? verifyPath(raw, base, { env }) : { refusal: 'no base directory (OMC_TEAM_WORKTREE_PATH and OMC_PROVIDER_FILE_ROOT are not set)' };
    if (w.refusal) return { refused: true, status: ADVISOR_STATUSES.REFUSED_PATH, message: `path ${raw} refused (${w.refusal}); fix the question or remove the FILES field` };
    named.push({ raw, real: w.real });
  }
  // git worktree: HEAD, stat and diff (no shell, -C on the worktree); a git error is a section with information, not a refusal (the diff helps, it is not a condition).
  // The diff base is the parameter OMC_PROVIDER_ADVISOR_DIFF_BASE (HEAD by default); for a team task the lead sets the
  // start ref of the task, because `git diff HEAD` does not cover changes the worker already committed; untracked files
  // (git ls-files --others --exclude-standard) join the diff and are embedded like named files (the same count and byte
  // limits; the typical task result is new files).
  const diffBase = String(env.OMC_PROVIDER_ADVISOR_DIFF_BASE || 'HEAD').trim() || 'HEAD';
  const git = (args) => spawnSync('git', ['-C', base, ...args], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  const gitOk = (result) => result && result.status === 0 ? String(result.stdout || '') : null;
  const head = base ? gitOk(git(['rev-parse', 'HEAD']))?.trim() || null : null;
  const statText = base ? gitOk(git([...GIT_DIFF_CONFIG, 'diff', ...GIT_DIFF_FORMAT, diffBase, '--stat', '--', ...DIFF_PATHSPEC])) : null;
  const diffText = base ? gitOk(git([...GIT_DIFF_CONFIG, 'diff', ...GIT_DIFF_FORMAT, diffBase, '--', ...DIFF_PATHSPEC])) : null;
  const untracked = base ? (gitOk(git(['ls-files', '--others', '--exclude-standard', '--', '.', ...OMC_STATE_EXCLUDE])) || '').split('\n').filter(Boolean) : [];
  // Fixed sections: context, plan, question (fields; materials trimmed to head plus tail).
  const sections = [];
  if (context) sections.push(`WORKER CONTEXT:\n${context}\n`);
  sections.push(planSection || 'TASK PLAN FROM THE LEAD: none found.\n');
  // Question fields in the template order, then the remaining ones in input order; each value goes through the material trimming (head plus tail).
  const ORDER = ['DECISION', 'TRIED', 'TEST TAIL', 'HYPOTHESIS', 'EVIDENCE', 'FILES'];
  const emitted = new Set();
  const questionParts = ['WORKER QUESTION (question template):'];
  for (const name of ORDER) {
    if (fields[name] === undefined) continue;
    emitted.add(name);
    questionParts.push(`${name}: ${trimMaterial(fields[name], S.materialHead, S.materialTail).text}`);
  }
  for (const name of order) {
    if (emitted.has(name)) continue;
    questionParts.push(`${name}: ${trimMaterial(fields[name], S.materialHead, S.materialTail).text}`);
  }
  sections.push(`${questionParts.join('\n')}\n`);
  // Budget of the whole input: the core (context, plan, question) is subtracted from the cap; components join greedily.
  const core = sections.join('\n');
  let left = S.input - core.length;
  const skippedDiff = [];
  // Tracked changes under the excluded state paths are not in the diff. They are reported as omitted, so the gate refuses
  // instead of approving a diff that holds files the reviewer did not see.
  const excludedTracked = base ? (gitOk(git(['diff', '--name-only', '--no-renames', '-z', diffBase, '--', ...OMC_STATE_PATHS])) || '').split('\0').filter(Boolean) : [];
  for (const name of excludedTracked) skippedDiff.push(`${name} (tracked under .omc/state or .omc/artifacts, excluded from the review)`);
  const skippedFiles = [];
  const skippedUntracked = [];
  const partialFiles = []; // embedded only up to the input budget
  const shown = Object.create(null); // keyed by file names (see shownFromPrompt)
  const shownFiles = [];
  const addFile = (file) => { if (!shownFiles.includes(file)) shownFiles.push(file); };
  // TASK DIFF: header, then the stat and per file; the stat whole or with a marker.
  const diffParts = [];
  if (!base) diffParts.push('TASK DIFF: no worktree (OMC_TEAM_WORKTREE_PATH and OMC_PROVIDER_FILE_ROOT are not set); there is no diff.');
  else if (statText === null || diffText === null) diffParts.push('TASK DIFF: reading the diff failed (no git repository or a diff over the read buffer).');
  else if (!diffText.trim() && untracked.length === 0) diffParts.push(`TASK DIFF: no changes (git diff ${diffBase} is empty and there are no untracked files).`);
  else if (!diffText.trim()) diffParts.push(`TASK DIFF: the diff against ${diffBase} is empty (changes are committed; untracked files below).`);
  else {
    diffParts.push(`TASK DIFF (git diff ${diffBase} --stat):`);
    for (const row of statText.trimEnd().split('\n')) {
      if (row.length + 1 > left - MARKER_RESERVE) { diffParts.push('[OMITTED: the diff stat is over the input budget]'); left = 0; break; }
      diffParts.push(row);
      left -= row.length + 1;
    }
    for (const wp of parseDiff(diffText)) {
      if (wp.binary) { skippedDiff.push(`${wp.file} (binary)`); continue; }
      // A file without hunks (a mode-only change or an empty file) has no numbered lines; its header rows are embedded as they are,
      // so the reviewer sees the change and can cite it.
      const embedded = wp.hunks.length === 0 ? headerOnlyFile(wp) : embedDiffFile(wp, Infinity);
      const block = embedded.lines.join('\n');
      if (wp.deleted) {
        // The same secret scan as a modified file: the removed lines of a deleted file are text of the diff and carry its secrets.
        if (secretsInText(block).length > 0) { skippedDiff.push(`${wp.file} (suspected secret in the diff)`); continue; }
        if (block.length + 48 > left) { skippedDiff.push(`${wp.file} (input budget exhausted)`); continue; }
        diffParts.push(`=== diff file ${wp.file} (deleted) ===\n${block}`);
        left -= block.length + 48;
        addFile(wp.file);
        continue;
      }
      if (block.length > S.diffFile) { skippedDiff.push(`${wp.file} (${block.length} characters of diff; over the diff budget of a file ${S.diffFile})`); continue; }
      // A scan for secret patterns on the diff block before embedding: a hit means the file is skipped with a reason
      // (no shown entry), and the secret does not go to the advisor or to the provider.
      if (secretsInText(block).length > 0) { skippedDiff.push(`${wp.file} (suspected secret in the diff)`); continue; }
      if (block.length <= left - MARKER_RESERVE) {
        diffParts.push(`=== diff file ${wp.file} ===\n${block}`);
        left -= block.length + 48;
        addFile(wp.file);
        continue;
      }
      // A component within its own budget but over the input budget: trimmed on whole lines to the rest of the budget.
      const cut = embedDiffFile(wp, left);
      if (cut.shownNumbers.length > 0) {
        diffParts.push(`=== diff file ${wp.file} (trimmed to the input budget) ===\n${cut.lines.join('\n')}`);
        addFile(wp.file);
        partialFiles.push(`${wp.file} (trimmed to the input budget)`);
      } else {
        skippedDiff.push(`${wp.file} (input budget exhausted)`);
      }
      left = 0;
    }
  }
  // NAMED FILES: count, bytes per file and in total, input budget; over its own budget a file drops out whole.
  const fileParts = [];
  let totalBytes = 0;
  let embeddedCount = 0;
  for (const { raw, real } of named) {
    const rel = baseReal ? slashed(relative(baseReal, real), nodePath) : real;
    let st = null;
    try { st = statSync(real); } catch { st = null; }
    if (!st || !st.isFile()) return { refused: true, status: ADVISOR_STATUSES.REFUSED_PATH, message: `path ${raw} refused (not a regular file)` };
    if (embeddedCount >= S.fileCount) { skippedFiles.push(`${rel} (file count limit ${S.fileCount})`); continue; }
    const bytes = st.size;
    if (bytes > S.fileBytes) { skippedFiles.push(`${rel} (${bytes} B; over the file budget ${S.fileBytes} B)`); continue; }
    if (totalBytes + bytes > S.filesTotalBytes) { skippedFiles.push(`${rel} (${bytes} B; in total over the files budget ${S.filesTotalBytes} B)`); continue; }
    let content = null;
    try { content = readFileSync(real, 'utf8'); } catch { content = null; }
    if (content === null) { skippedFiles.push(`${rel} (inaccessible at read time)`); continue; }
    if (content.includes('\u0000')) { skippedFiles.push(`${rel} (binary)`); continue; }
    // A scan for secret patterns on the file content before embedding: a hit means the file is skipped.
    if (secretsInText(content).length > 0) { skippedFiles.push(`${rel} (suspected secret in the content)`); continue; }
    const embeddedFile = embedFile(content, Math.min(S.fileBytes * 4, left));
    if (!embeddedFile.lines.length) { skippedFiles.push(`${rel} (input budget exhausted)`); continue; }
    const n = embeddedFile.lineCount;
    fileParts.push(`=== file ${rel} (${n} ${n === 1 ? 'line' : 'lines'}) ===\n${embeddedFile.lines.join('\n')}`);
    addFile(rel);
    left -= embeddedFile.lines.join('\n').length + 64;
    embeddedCount += 1;
    totalBytes += bytes;
  }
  // Assembly of the whole, omission markers and metadata for the journal.
  const parts = [core];
  if (diffParts.length) parts.push(diffParts.join('\n') + '\n');
  if (fileParts.length || skippedFiles.length) {
    const filesBlock = [...fileParts];
    if (skippedFiles.length) filesBlock.push(`FILES OMITTED: ${skippedFiles.join('; ')}`);
    parts.push(`NAMED FILES (embedded by the script):\n${filesBlock.join('\n')}\n`);
  }
  // UNTRACKED FILES: the result of a task is often new files; embedded like named files (embedFile with line numbers,
  // the same count and byte limits, a separate budget counter) with line numbers and an entry in shown, so the advisor
  // may quote them legitimately.
  const untrackedParts = [];
  let untrackedBytes = 0;
  let untrackedCount = 0;
  for (const name of untracked) {
    // The same verification as the named files (credential pattern, realpath under the worktree, .git/.claude/.omc, key names);
    // a symbolic link in the worktree is not embedded, its target is never read.
    const w = verifyPath(name, base, { env });
    if (w.refusal) { skippedUntracked.push(`${name} (${w.refusal})`); continue; }
    let entry = null;
    try { entry = lstatSync(join(base, name), { throwIfNoEntry: false }); } catch { entry = null; }
    if (!entry) { skippedUntracked.push(`${name} (inaccessible at read time)`); continue; }
    if (entry.isSymbolicLink()) { skippedUntracked.push(`${name} (symbolic link)`); continue; }
    const real = w.real;
    let st = null;
    try { st = statSync(real); } catch { st = null; }
    if (!st || !st.isFile()) { skippedUntracked.push(`${name} (inaccessible at read time)`); continue; }
    if (untrackedCount >= S.fileCount) { skippedUntracked.push(`${name} (file count limit ${S.fileCount})`); continue; }
    if (st.size > S.fileBytes) { skippedUntracked.push(`${name} (${st.size} B; over the file budget ${S.fileBytes} B)`); continue; }
    if (untrackedBytes + st.size > S.filesTotalBytes) { skippedUntracked.push(`${name} (${st.size} B; in total over the files budget ${S.filesTotalBytes} B)`); continue; }
    let content = null;
    try { content = readFileSync(real, 'utf8'); } catch { content = null; }
    if (content === null || content.includes('\u0000')) { skippedUntracked.push(`${name} (binary or inaccessible)`); continue; }
    if (secretsInText(content).length > 0) { skippedUntracked.push(`${name} (suspected secret in the content)`); continue; }
    const embeddedUntracked = embedFile(content, Math.min(S.fileBytes * 4, left));
    if (!embeddedUntracked.lines.length) { skippedUntracked.push(`${name} (input budget exhausted)`); continue; }
    untrackedParts.push(`=== file ${name} (untracked, ${embeddedUntracked.lineCount} lines) ===\n${embeddedUntracked.lines.join('\n')}`);
    if (embeddedUntracked.trimmed) partialFiles.push(`${name} (trimmed to the input budget)`);
    addFile(name);
    left -= embeddedUntracked.lines.join('\n').length + 64;
    untrackedCount += 1;
    untrackedBytes += st.size;
  }
  if (untrackedParts.length || skippedUntracked.length) {
    const untrackedBlock = [...untrackedParts];
    if (skippedUntracked.length) untrackedBlock.push(`UNTRACKED FILES OMITTED: ${skippedUntracked.join('; ')}`);
    parts.push(`UNTRACKED FILES (embedded by the script):\n${untrackedBlock.join('\n')}\n`);
  }
  if (skippedDiff.length) parts.push(`FILES OMITTED FROM THE DIFF: ${skippedDiff.join('; ')}`);
  let prompt = parts.join('\n');
  if (token) prompt = `${prompt}\nINPUT TOKEN: ${token}\n`; // the token in the input (proof of reading); the tail survives the hard cap
  const hardTrimmed = prompt.length > S.input;
  if (hardTrimmed) { // the final guarantee of the cap: head plus tail in proportion to the cap itself (with a reserve for the marker)
    const headChars = Math.floor(S.input * 0.6);
    prompt = trimMaterial(prompt, headChars, S.input - headChars - 80).text;
  }
  // shown is recomputed from the FINISHED prompt (after the hard trimming), not from the buffers before trimming: the
  // trimming removes lines, so a shown list from the embedded numbers would be too wide and the verdict validator
  // would treat a quote of a line the advisor did not see as valid.
  for (const [file, nums] of Object.entries(shownFromPrompt(prompt, shownFiles))) shown[file] = rangesFromNumbers(nums.sort((x, y) => x - y));
  const meta = {
    input_hash: createHash('sha256').update(prompt).digest('hex'),
    size: Buffer.byteLength(prompt, 'utf8'),
    files: shownFiles,
    shown,
    head,
    decision_chars: decision.length,
    token: token || null,
    // Changed files the input does not show whole (a diff or an untracked file dropped or cut to the budget), and whether the
    // hard cap cut the input. A caller that needs every changed file in full refuses when either is set.
    omitted: [...skippedDiff, ...skippedUntracked, ...partialFiles],
    hardTrimmed,
  };
  return { prompt, meta };
}

// --- Scan for secret patterns: the diff, named files and untracked files are scanned before embedding (a hit means the
// file is skipped), and the advice of the advisor is redacted before stdout and before the journal write
// (provider-advisor.cjs). No network, no key.
const SECRET_PATTERNS = [
  // GitHub tokens: an installation token `ghs_<app id>_<JWT>` or `ghs_<JWT>`, else 36 letters and digits or more after `ghp_` and its kin, so a placeholder
  // such as `ghp_xxxxxxxxxx` is no hit. What stands before a token is not checked: it can be an escape (`\n`, `%2F`, `\u003d`) that ends in a letter.
  /github_pat_(?=[A-Za-z0-9_]{0,60}[A-Za-z0-9]{20})[A-Za-z0-9_]{40,}/g, // fine-grained GitHub tokens; 20 letters and digits in a row: `test_github_pat_...` can be a name
  // The limit on the JWT header keeps the time linear. A part of the JWT ends where the next such token starts. maskSecrets masks the credential
  // shapes first, and they take the header only: `ghs_[REDACTED].<payload>.<signature>` is such a token too.
  /ghs_(?:\[REDACTED\]|(?:\d+_)?eyJ[A-Za-z0-9_-]{10,500})(?:\.(?:(?!ghs_(?:\[REDACTED\]|(?:\d+_)?eyJ))[A-Za-z0-9_-]){10,}){2}/g,
  /gh[pousr]_[A-Za-z0-9]{36,}(?:_[A-Za-z0-9]{36,})*/g,
  // The minimums are those of usual keys, so a placeholder such as `glpat-xxxxxxxxxx` is no hit. GitLab and Google state no length. Slack states
  // that the secret of a user token from before August 2016 can have 6 or 10 characters, so the shortest of those pass. A newer GitLab token has
  // parts after dots.
  /glpat-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g,
  /xox[abceprs]-[A-Za-z0-9_-]{20,}/g,
  // A lower-case path such as `tests/xoxd-test/fixtures/event.json` is no hit: the first 20 characters of a cookie hold a capital, a digit or a `%`.
  /xoxd-(?=\S{0,19}[A-Z0-9%])(?:[A-Za-z0-9%+/=_-]|\\+(?:\/|u00(?:2[bBfF]|3[dD]))){20,}/g, // `xoxd-` is a cookie, often percent-encoded; JSON can write its `/` as `\/` or `\u002f`, and JSON in JSON doubles the backslash
  /xapp-\d-[A-Za-z0-9-]{20,}/g,
  /AIza[A-Za-z0-9_-]{35,}/g,
  /-----BEGIN [A-Za-z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Za-z ]*PRIVATE KEY-----/g, // PEM keys
  /sk-[A-Za-z0-9_\-]{20,}/g, // keys of the form sk-...
  /AKIA[0-9A-Z]{16}/g, // AWS access key id
  /\bASIA[0-9A-Z]{16}\b/g, // temporary AWS access key id (the whole key only: "ASIA" also starts words in capitals)
  /\b(?:gsk_|xai-)[A-Za-z0-9]{20}[A-Za-z0-9_-]*/g, // 20 letters and digits: `gsk_` and `xai-` also start ordinary names
  /Bearer [A-Za-z0-9._\-]{20,}/g, // tokens of the Authorization header
  /(?:^|[+\- \t])([A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_]*)\s*=\s*(["']?)(\S{12,})\2\s*$/gm, // lines and diff rows NAME=long value
];
// The places of the secrets in a text, in order. Every pattern reads the original text and overlapping matches count as one secret, since a
// part of a long key can look like another key.
// What is attached to a secret without a gap can be the rest of another one whose start the first match took, and so can the value behind a
// `Bearer` at its end. It matches the empty text when there is neither.
const ATTACHED = /(?:[A-Za-z0-9_-]{16,})?(?:(?<=Bearer)\s+[A-Za-z0-9._\-]{20,})*/y;
// The [start, end] of every match, sorted. The text is searched a second time with `+` for the first matches: it can give the key behind it
// the word boundary that its pattern asks for, and a `NAME=value` the separator before its name.
function secretMatches(text) {
  const search = (s) => SECRET_PATTERNS.flatMap((pattern) => [...s.matchAll(pattern)].map((m) => [m.index, m.index + m[0].length]));
  const byStart = (a, b) => a[0] - b[0];
  const found = search(text).sort(byStart);
  if (found.length === 0) return found;
  let filled = '';
  for (const [start, end] of found) {
    if (start > filled.length) filled += text.slice(filled.length, start);
    if (end > filled.length) filled += '+'.repeat(end - filled.length);
  }
  return found.concat(search(filled + text.slice(filled.length))).sort(byStart);
}
// The matches as places that do not overlap.
function secretSpans(text, matches) {
  const spans = [];
  for (const [start, end] of matches) {
    const last = spans[spans.length - 1];
    if (last && end <= last[1]) continue;
    ATTACHED.lastIndex = end;
    const to = end + ATTACHED.exec(text)[0].length;
    if (last && start < last[1]) last[1] = to;
    else spans.push([start, to]);
  }
  return spans;
}
function secretsInText(text) {
  const s = String(text ?? '');
  // Unique. The longest come first: a caller that replaces them one by one must not cut a long one by a short one.
  // A key inside a longer hit is listed too: the same key can stand elsewhere in a place where its pattern does not find it.
  const matches = secretMatches(s);
  return [...new Set([...secretSpans(s, matches), ...matches].map(([start, end]) => s.slice(start, end)))].sort((a, b) => b.length - a.length);
}
function redactPatterns(text) {
  const s = String(text ?? '');
  let out = '';
  let from = 0;
  for (const [start, end] of secretSpans(s, secretMatches(s))) {
    out += `${s.slice(from, start)}[REDACTED]`;
    from = end;
  }
  return out + s.slice(from);
}
// Inline credentials of the package text, read after the credential shapes of redact.cjs. A literal after password, passwd, secret or an API key
// name is masked (`password = "..."`), and so is a token-like value with a digit after an API key name (`apiKey: abcd1234efgh5678`). A code line
// such as `apiKey: string;` or `if (apiKey === undefined)` has neither and stays as it is. A JWT (`eyJ...`), an `SG.` key and a dotted value
// with a segment of eight characters and two digits (`SG.abc123def456.ghi789jkl012`) are masked whole; a code reference such as
// `process.env.S3_ACCESS_KEY` or `config.v2.key` has no such segment and stays. `_authToken=` and `npm_` are npm registry tokens.
const PACKAGE_INLINE_PATTERNS = [
  [/((?:password|passwd|secret|api[_-]?key|x-api-key)"?\s*[:=]\s*)(["'])(?:(?!\2)[^\r\n])+\2/gi, '$1$2[REDACTED]$2'],
  [/((?:api[_-]?key|x-api-key|authorization)\s*[:=]\s*)([\w~+/.-][\w~+/=.-]{11,})/gi, (match, name, value) => {
    if (!isCredentialValue(value)) return match;
    const sentenceDots = value.match(/\.+$/);
    return `${name}[REDACTED]${sentenceDots ? sentenceDots[0] : ''}`;
  }],
  [/(_authToken=)(?!=)[^\s"'&]+/gi, '$1[REDACTED]'],
  [/\bnpm_[A-Za-z0-9]{10,}/g, 'npm_[REDACTED]'],
];
// The value after an API key or authorization name is a credential when it has no dot and a digit, when it is a JWT or an SG. key, or when a
// dot-separated segment has eight characters and two digits. A code reference such as `user.session2.id` has one digit in each segment.
// The dots that end a sentence after the value (`api_key: abcdefghijk1.`) are not part of it: they are cut before the test and kept after the mask.
function isCredentialValue(value) {
  const bare = value.replace(/\.+$/, '');
  if (/^(?:eyJ|SG\.)/.test(bare)) return true;
  if (!bare.includes('.')) return /\d/.test(bare);
  return bare.split('.').some((segment) => segment.length >= 8 && (segment.match(/\d/g) || []).length >= 2);
}

// The masking of the webchat package and of its write check: the credential shapes of redact.cjs, the inline credentials above, then the
// patterns of the secret scan.
function maskSecrets(text) {
  return maskWithInstallationJwts(text, (original) => {
    let s = maskCredentialShapes(original);
    for (const [pattern, replacement] of PACKAGE_INLINE_PATTERNS) s = s.replace(pattern, replacement);
    return redactPatterns(s);
  });
}

// File masks (maskFileSecrets) are separate from maskSecrets: maskSecrets also serves text that is not a file, and its rules match ordinary words
// such as `sk-` inside `task-size-...` or `bearer authentication`.
// The label may carry a prefix and a suffix (`-----BEGIN PGP PRIVATE KEY BLOCK-----`).
const KEY_BLOCK_BEGIN = /-----BEGIN [A-Za-z ]{0,100}PRIVATE KEY[A-Za-z ]{0,100}-----/g;
const KEY_BLOCK_END = /-----END [A-Za-z ]{0,100}PRIVATE KEY[A-Za-z ]{0,100}-----/g;
// Masks each private key block that has its END line. A BEGIN line alone, such as a string in source code, stays. Each search goes on
// from the last match, so the time is linear in the length of the text.
function maskKeyBlocks(text) {
  let out = '';
  let from = 0;
  KEY_BLOCK_BEGIN.lastIndex = 0;
  for (let begin = KEY_BLOCK_BEGIN.exec(text); begin; begin = KEY_BLOCK_BEGIN.exec(text)) {
    KEY_BLOCK_END.lastIndex = KEY_BLOCK_BEGIN.lastIndex;
    if (!KEY_BLOCK_END.test(text)) break;
    out += `${text.slice(from, begin.index)}[REDACTED]`;
    from = KEY_BLOCK_END.lastIndex;
    KEY_BLOCK_BEGIN.lastIndex = from;
  }
  return out + text.slice(from);
}
const CODE_FILE = /\.(?:[cm]?[jt]sx?|c|cc|cpp|cs|go|h|hpp|java|kt|md|php|py|rb|rs|sh|swift|vue|svelte|bash|zsh|ps1|lua|scala)$/i;
// `key$` names a key such as `signing_key`, `apiKey` or `accesskey`, but not an ordinary word that ends in key;
// `(?:^|[_.-])key(?:[_.-]|$)` names a key with KEY as a word part (PRIVATE_KEY_B64, R2_ACCESS_KEY_ID).
const CONFIG_SECRET_KEY = /password|passwd|secret|token|_auth|api_?key|(?<!(?:^|[_.-])(?:mon|tur|don|hoc|joc|whis|hot))key$|(?:^|[_.-])key(?:[_.-]|$)/i;
const FILE_AUTH_HEADER_PATTERN = /(\bauthorization["']?\]?\s*[:=]\s*["']?(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{20,}/gi;
const FILE_NAME_VALUE_PATTERN = /((?:^|[+\- \t])[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_]*\s*=\s*)(["']?)(\S{12,})\2(\s*)$/gm;
// A value looks like a credential when it has only token characters and isCredentialValue accepts it: a regex or code such as
// `/^[0-9a-f]{64}$/;` has other characters and stays.
const looksLikeCredential = (value) => /^[\w+/=.~-]+$/.test(value) && isCredentialValue(value);
// A line of a configuration file: the first key on it that names a secret masks the rest of the line, value included. A key is a name that has
// no word character, dot or dash before it and is followed by `:` or `=` (a quote may sit around the key). A key with an empty value stays.
function maskConfigLine(line) {
  const keyPattern = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)(["']?\s*[:=]\s*)/g;
  for (let m = keyPattern.exec(line); m; m = keyPattern.exec(line)) {
    if (!CONFIG_SECRET_KEY.test(m[1])) continue;
    const start = m.index + m[0].length;
    const rest = line.slice(start);
    if (rest.trim() === '') return line;
    return `${line.slice(0, start)}[REDACTED]${rest.slice(rest.trimEnd().length)}`;
  }
  return line;
}

// The masking of a file by its name (file is the path the offload worker reads or writes). A code file (CODE_FILE) keeps the credential shapes, the
// PEM blocks, an Authorization bearer header and a quoted value after a password, secret or API key name, and masks a NAME=value line only when the
// value looks like a credential. Any other file (a configuration file, a file with an unknown name or without an extension) masks the whole value of a
// line whose key names a secret, whatever the value looks like.
function maskFileSecrets(text, file) {
  return maskWithInstallationJwts(text, (original) => maskFileText(original, file));
}
function maskFileText(text, file) {
  let s = maskKeyBlocks(text);
  s = maskCredentialShapesExceptBearer(s);
  s = s.replace(FILE_AUTH_HEADER_PATTERN, '$1[REDACTED]');
  if (CODE_FILE.test(basename(file))) {
    s = s.replace(FILE_NAME_VALUE_PATTERN, (match, head, quote, value, tail) => (looksLikeCredential(value) ? `${head}${quote}[REDACTED]${quote}${tail}` : match));
  } else {
    s = s.split('\n').map(maskConfigLine).join('\n');
  }
  for (const [pattern, replacement] of PACKAGE_INLINE_PATTERNS) s = s.replace(pattern, replacement);
  return s;
}

// The diff set of a task: `git diff <diffBase>` plus untracked files (content with headers). The shared carrier of the
// stale hash in the advisor script and of the DIFF section in buildInput; returns { ok, text } or { ok: false } with no
// worktree or on a git failure.
function collectTaskDiff(base, diffBase = 'HEAD') {
  if (!base) return { ok: false, text: '' };
  const g = spawnSync('git', ['-C', base, ...GIT_DIFF_CONFIG, 'diff', ...GIT_DIFF_FORMAT, diffBase, '--', ...DIFF_PATHSPEC], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  if (!g || g.status !== 0) return { ok: false, text: '' };
  let text = String(g.stdout || '');
  const ls = spawnSync('git', ['-C', base, 'ls-files', '--others', '--exclude-standard', '--', '.', ...OMC_STATE_EXCLUDE], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  if (ls && ls.status === 0) {
    for (const name of String(ls.stdout || '').split('\n')) {
      if (!name.trim()) continue;
      let content = null;
      try { content = readFileSync(join(base, name), 'utf8'); } catch { continue; }
      if (content === null || content.includes('\u0000')) continue; // binary files stay out of the set
      text += `\n=== untracked ${name} ===\n${content}`;
    }
  }
  return { ok: true, text };
}

// Comparison of the diff hash of the start row with the current set. Returns true (STALE), false (fresh) or null
// (state unknown).
function compareDiffHash({ base, diffBase = 'HEAD', startHash, startHead = null, nowHead = null } = {}) {
  if (!startHash) return null;
  if (!base) return null;
  const z = collectTaskDiff(base, diffBase);
  if (!z.ok) return null;
  const hash = createHash('sha256').update(z.text).digest('hex');
  if (hash !== startHash) return true;
  if (startHead) {
    const g = nowHead !== null ? { status: 0, stdout: nowHead } : spawnSync('git', ['-C', base, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    const h = g && g.status === 0 ? String(g.stdout || '').trim() : null;
    if (h && h !== startHead) return true;
  }
  return false;
}

module.exports = { enabled, caps, parseFields, trimMaterial, verifyPath, verifyTarget, writeRefusal, embedFile, embedDiffFile, parseDiff, shownFromPrompt, buildInput, secretsInText, redactPatterns, maskSecrets, maskFileSecrets, collectTaskDiff, compareDiffHash, TEMPLATE, FIELD_NAMES, credentialPatterns, FORBIDDEN_COMPONENTS, KEY_NAME_PATTERN };
