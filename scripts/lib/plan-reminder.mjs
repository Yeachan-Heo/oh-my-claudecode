import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';

// The plansDirectory setting, read from the settings files in lookup order; the first file that sets a non-blank string wins.
function configuredPlansDirectory(directory) {
  const files = [
    join(directory, '.claude', 'settings.local.json'),
    join(directory, '.claude', 'settings.json'),
    join(getClaudeConfigDir(), 'settings.json'),
  ];
  for (const file of files) {
    let value;
    try {
      value = JSON.parse(readFileSync(file, 'utf-8'))?.plansDirectory;
    } catch {
      continue;
    }
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

// The project-local plans directory, relative to the project directory (the same relative form pre-tool-enforcer uses).
const PROJECT_PLANS_DIR = join('.omc', 'plans');

/**
 * The directories that hold plan files for a project: `<omcRoot>/plans` (the project's `.omc/plans` when no state root is
 * given), the plansDirectory setting when it is set (relative values are resolved against the project directory), and the
 * shared Claude plans directory.
 *
 * @param {string} directory - Project directory
 * @param {string} [omcRoot] - Canonical OMC state root of the project (resolveOmcStateRoot)
 * @returns {Array<{path: string, shared: boolean}>}
 */
export function planDirectories(directory, omcRoot) {
  const projectPlans = omcRoot === undefined ? join(directory, PROJECT_PLANS_DIR) : join(omcRoot, 'plans');
  const dirs = [{ path: projectPlans, shared: false }];
  const configured = configuredPlansDirectory(directory);
  if (configured !== null) {
    dirs.push({ path: isAbsolute(configured) ? configured : resolve(directory, configured), shared: false });
  }
  dirs.push({ path: join(getClaudeConfigDir(), 'plans'), shared: true });
  return dirs;
}

// Plan reminder for a new session (opt-in OMC_PLAN_REMINDER=1). A plan that ExitPlanMode names, or a Write or Edit of a plan file,
// is recorded as one JSON line in the project's state (state/plan-pointer.jsonl), which ties a plan in a shared directory to the
// project that wrote it. On SessionStart with source "startup" the latest plan of the project is offered once per session, in
// full (up to FULL_MAX_CHARS); with source "clear" only its pointer is offered, and only for a plan changed within the
// OMC_PLAN_REMINDER_CLEAR_HOURS window. The block is claimed (marker written) only once the final context carries it.

const PLAN_POINTER_FILE = 'plan-pointer.jsonl';
const POINTER_MAX_BYTES = 64 * 1024;
const POINTER_KEEP_LINES = 200;
const SOURCE_DEADLINE_MS = 300;
const STALE_PLAN_MS = 14 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_CLEAR_HOURS = 12;
const FULL_MAX_CHARS = 1800;
const CLEAR_MAX_CHARS = 300;
const SHORT_MAX_CHARS = 200;
const TITLE_MAX_CHARS = 120;
const READ_IT_CLOSING = 'Read it if the new task concerns it.';
const FULL_CLOSING = 'Continue only if this plan matches the latest user request.';
const NO_PROGRESS = { total: 0, completed: 0 };
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

export function planReminderEnabled(env) {
  return env.OMC_PLAN_REMINDER === '1';
}

export function planPointerPath(omcRoot) {
  return join(omcRoot, 'state', PLAN_POINTER_FILE);
}

function absolutePath(directory, path) {
  return isAbsolute(path) ? path : resolve(directory, path);
}

function isInside(directory, path) {
  const rel = relative(directory, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

// The real paths of the plan directories that lie inside the project, its OMC state root or the Claude config dir. A plan directory
// that resolves elsewhere (a symlink, or a plansDirectory setting) holds no plan. A missing plans directory holds no plan either.
function realPlanDirectories(directory, omcRoot) {
  const roots = [directory, omcRoot, getClaudeConfigDir()].map(realpathOrNull).filter((root) => root !== null);
  const dirs = [];
  for (const dir of planDirectories(directory, omcRoot)) {
    const real = realpathOrNull(dir.path);
    if (real !== null && roots.some((root) => isInside(root, real))) dirs.push(real);
  }
  return dirs;
}

// A plan is a regular file whose real path, after every symlink in the path is resolved, lies inside a plan directory.
function isPlanFile(path, realDirs) {
  try {
    const target = realpathSync(path);
    return statSync(target).isFile() && realDirs.some((dir) => isInside(dir, target));
  } catch {
    return false;
  }
}

function planPointerTarget(directory, omcRoot, toolName, toolInput, toolResponse) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'ExitPlanMode') {
    const response = toolResponse && typeof toolResponse === 'object' ? toolResponse : {};
    const named = typeof response.filePath === 'string' && response.filePath !== '' ? response.filePath : input.planFilePath;
    return typeof named === 'string' && named !== '' ? absolutePath(directory, named) : null;
  }
  if (toolName === 'Write' || toolName === 'Edit') {
    if (typeof input.file_path !== 'string' || input.file_path === '') return null;
    const filePath = absolutePath(directory, input.file_path);
    return planDirectories(directory, omcRoot).some((dir) => isInside(dir.path, filePath)) ? filePath : null;
  }
  return null;
}

function trimPointerFile(file) {
  try {
    if (statSync(file).size <= POINTER_MAX_BYTES) return;
    const lines = readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim() !== '');
    atomicWriteFileSync(file, `${lines.slice(-POINTER_KEEP_LINES).join('\n')}\n`);
  } catch {
    // The next pointer write trims again.
  }
}

// The PostToolUse side. One appended line per plan write keeps parallel hooks from losing entries. Returns the recorded path or null.
export function recordPlanPointer(omcRoot, { directory, sessionId, toolName, toolInput, toolResponse }) {
  const path = planPointerTarget(directory, omcRoot, toolName, toolInput, toolResponse);
  if (path === null) return null;
  const file = planPointerPath(omcRoot);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify({ path, session_id: sessionId || '', recorded_at: new Date().toISOString() })}\n`);
  trimPointerFile(file);
  return path;
}

function readPointerEntries(omcRoot) {
  let text;
  try {
    text = readFileSync(planPointerPath(omcRoot), 'utf-8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.path === 'string') entries.push(entry);
    } catch {
      // A torn line is skipped; the next write appends after it.
    }
  }
  return entries;
}

function activeBoulderPlan(directory, omcRoot, realDirs) {
  try {
    const state = JSON.parse(readFileSync(join(omcRoot, 'boulder.json'), 'utf-8'));
    const active = typeof state?.active_plan === 'string' && state.active_plan !== '' ? absolutePath(directory, state.active_plan) : null;
    return active !== null && isPlanFile(active, realDirs) ? active : null;
  } catch {
    return null;
  }
}

function newestPlanIn(dir, realDirs) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const path = join(dir, name);
    if (!isPlanFile(path, realDirs)) continue;
    let mtimeMs;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (best === null || mtimeMs > best.mtimeMs) best = { path, mtimeMs };
  }
  return best?.path ?? null;
}

// The newest plan of a configured plans directory that lies inside the project. The shared directory is never read here.
function newestConfiguredPlanInProject(directory, omcRoot, realDirs) {
  const projectPlans = resolve(omcRoot, 'plans');
  for (const dir of planDirectories(directory, omcRoot)) {
    if (dir.shared || !isInside(directory, dir.path) || resolve(dir.path) === projectPlans) continue;
    const path = newestPlanIn(dir.path, realDirs);
    if (path !== null) return path;
  }
  return null;
}

// The sources in order: the active boulder plan, the plan of the last pointer, the newest plan of the project, the newest plan of a
// configured plans directory inside the project. The deadline is checked between the sources; past it, nothing is offered.
function findLatestPlan(directory, omcRoot, pointers, deadline) {
  const realDirs = realPlanDirectories(directory, omcRoot);
  const lastPointed = pointers.findLast((entry) => isPlanFile(entry.path, realDirs))?.path ?? null;
  const sources = [
    () => activeBoulderPlan(directory, omcRoot, realDirs),
    () => lastPointed,
    () => newestPlanIn(join(omcRoot, 'plans'), realDirs),
    () => newestConfiguredPlanInProject(directory, omcRoot, realDirs),
  ];
  for (const source of sources) {
    if (Date.now() > deadline) return null;
    const path = source();
    if (path !== null) return path;
  }
  return null;
}

function countSteps(content) {
  const unchecked = content.match(/^[-*]\s*\[\s*\]/gm)?.length ?? 0;
  const checked = content.match(/^[-*]\s*\[[xX]\]/gm)?.length ?? 0;
  return { total: unchecked + checked, completed: checked };
}

function planTitle(content, path) {
  const heading = content.split('\n').find((line) => /^#\s+\S/.test(line));
  const title = heading ? heading.replace(/^#\s+/, '').trim() : basename(path, '.md');
  return title.slice(0, TITLE_MAX_CHARS);
}

const escapeEnvelope = (text) => text.replaceAll('</session-restore', '<\\/session-restore');

// The age in hours; with `clock`, the modification time as well (the clear pointer). The short forms keep the age only, to fit 200 characters.
function modifiedLine(mtimeMs, progress, clock = false) {
  const hours = Math.floor(Math.max(0, Date.now() - mtimeMs) / HOUR_MS);
  const steps = progress.total > 0 ? `, ${progress.completed} of ${progress.total} steps done` : '';
  const ago = `${hours} h ago${steps}`;
  return `Modified: ${clock ? `${new Date(mtimeMs).toISOString()}, ${ago}` : ago}`;
}

// The pointer: the path, the title (when shown) and the modification time, in one envelope. Null when it is longer than max.
function pointerText({ path, title, mtimeMs, progress, closing, max, clock = false }) {
  const lines = [
    '<session-restore kind="plan">',
    `Plan file: ${escapeEnvelope(path)}`,
    title ? `Title: ${escapeEnvelope(title)}` : null,
    modifiedLine(mtimeMs, progress, clock),
    closing,
    '</session-restore>',
  ].filter((line) => line !== null);
  const text = lines.join('\n');
  return text.length <= max ? text : null;
}

// The plan with its content, up to FULL_MAX_CHARS. A longer plan keeps its headings and its beginning.
function fullPlanText({ path, content, mtimeMs, progress }) {
  const head = [
    '<session-restore kind="plan">',
    '',
    '[PLAN FROM A PREVIOUS SESSION]',
    `Plan file: ${escapeEnvelope(path)}`,
    modifiedLine(mtimeMs, progress),
    '',
    '',
  ].join('\n');
  const tail = `\n\n${FULL_CLOSING}\n</session-restore>`;
  const available = FULL_MAX_CHARS - head.length - tail.length;
  if (available <= 0) return null;
  const safe = escapeEnvelope(content);
  let body = safe;
  if (safe.length > available) {
    const headings = safe.split('\n').filter((line) => /^#{1,6}\s/.test(line)).join('\n');
    body = `${headings ? `${headings}\n[...]\n` : ''}${safe}`.slice(0, available);
  }
  return `${head}${body}${tail}`;
}

function startupTexts(plan) {
  const stale = Date.now() - plan.mtimeMs > STALE_PLAN_MS;
  const progress = countSteps(plan.content);
  return {
    full: stale ? null : fullPlanText({ ...plan, progress }),
    short: pointerText({
      path: plan.path,
      title: stale ? null : planTitle(plan.content, plan.path),
      mtimeMs: plan.mtimeMs,
      progress: stale ? NO_PROGRESS : progress,
      closing: READ_IT_CLOSING,
      max: SHORT_MAX_CHARS,
    }),
  };
}

// After /clear only the pointer is offered, and only for a plan changed within the window. Nothing of the plan's content.
function clearTexts(plan, windowMs) {
  if (Date.now() - plan.mtimeMs > windowMs) return { full: null, short: null };
  const title = planTitle(plan.content, plan.path);
  return {
    full: pointerText({ path: plan.path, title, mtimeMs: plan.mtimeMs, progress: NO_PROGRESS, closing: READ_IT_CLOSING, max: CLEAR_MAX_CHARS, clock: true }),
    short: pointerText({ path: plan.path, title: null, mtimeMs: plan.mtimeMs, progress: NO_PROGRESS, closing: READ_IT_CLOSING, max: SHORT_MAX_CHARS }),
  };
}

function clearWindowMs(env) {
  const hours = Number(env.OMC_PLAN_REMINDER_CLEAR_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_CLEAR_HOURS) * HOUR_MS;
}

function remindedMarkerPath(omcRoot, sessionId) {
  return join(omcRoot, 'state', 'sessions', sessionId, 'plan-reminded');
}

function commitPlanReminder(omcRoot, sessionId, path) {
  try {
    atomicWriteFileSync(
      remindedMarkerPath(omcRoot, sessionId),
      `${JSON.stringify({ session_id: sessionId, plan: path, reminded_at: new Date().toISOString() }, null, 2)}\n`,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * The SessionStart side. Returns a start block for fitStartBlocks ({ id, full, short, commit }), or null when nothing is offered.
 * Its commit() writes the once-per-session marker; the caller runs it only after the final context carries the block.
 *
 * @param {{directory: string, omcRoot: string, data: object, env: object}} input
 */
export function preparePlanReminder({ directory, omcRoot, data, env }) {
  const source = data?.source;
  const sessionId = data?.session_id || data?.sessionId || '';
  if (!planReminderEnabled(env) || (source !== 'startup' && source !== 'clear')) return null;
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId) || existsSync(remindedMarkerPath(omcRoot, sessionId))) return null;

  const pointers = readPointerEntries(omcRoot);
  const path = findLatestPlan(directory, omcRoot, pointers, Date.now() + SOURCE_DEADLINE_MS);
  if (path === null) return null;
  // A plan that the same session wrote is not offered back to it.
  const writer = pointers.findLast((entry) => entry.path === path);
  if (writer?.session_id && writer.session_id === sessionId) return null;

  let plan;
  try {
    plan = { path, content: readFileSync(path, 'utf-8'), mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
  const texts = source === 'clear' ? clearTexts(plan, clearWindowMs(env)) : startupTexts(plan);
  if (texts.full === null && texts.short === null) return null;
  return {
    id: 'plan-reminder',
    full: texts.full,
    short: texts.short,
    commit: () => commitPlanReminder(omcRoot, sessionId, path),
  };
}
