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

// Plan reminder for a new session (on by default; OMC_PLAN_REMINDER=0 turns it off). A plan that ExitPlanMode names, or a Write or Edit
// of a plan file, is recorded as one JSON line in the project's state (state/plan-pointer.jsonl) with the branch of the checkout. That
// ties a plan in a shared directory to the project that wrote it. On SessionStart with source "startup" or "clear" the latest plan of
// the project is offered once per session: its name, path and next step, and in full (up to FULL_MAX_CHARS) only when it was written on
// the current branch and has open steps. A finished plan is not offered; after "clear" only a plan changed within the
// OMC_PLAN_REMINDER_CLEAR_HOURS window is. The block is claimed (marker written) only once the final context carries it.

const PLAN_POINTER_FILE = 'plan-pointer.jsonl';
const POINTER_MAX_BYTES = 64 * 1024;
const POINTER_KEEP_LINES = 200;
const SOURCE_DEADLINE_MS = 300;
const STALE_PLAN_MS = 14 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_CLEAR_HOURS = 12;
const FULL_MAX_CHARS = 1800;
const SUMMARY_MAX_CHARS = 400;
const TITLE_MAX_CHARS = 120;
const READ_IT_CLOSING = 'Read it if the new task concerns it.';
const FULL_CLOSING = 'Continue only if this plan matches the latest user request.';
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

// On by default; OMC_PLAN_REMINDER=0 turns it off.
export function planReminderEnabled(env) {
  return env.OMC_PLAN_REMINDER !== '0';
}

// The branch of the checkout, read from HEAD without a git process (SessionStart must not start one). Null when detached or unknown.
export function checkoutBranch(directory) {
  try {
    let gitDir = join(directory, '.git');
    if (statSync(gitDir).isFile()) {
      const gitdir = readFileSync(gitDir, 'utf-8').match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
      if (!gitdir) return null;
      gitDir = absolutePath(directory, gitdir);
    }
    const ref = readFileSync(join(gitDir, 'HEAD'), 'utf-8').trim().match(/^ref:\s*refs\/heads\/(.+)$/);
    return ref ? ref[1] : null;
  } catch {
    return null;
  }
}

export function planPointerPath(omcRoot) {
  return join(omcRoot, 'state', PLAN_POINTER_FILE);
}

function absolutePath(directory, path) {
  return isAbsolute(path) ? path : resolve(directory, path);
}

// The open-questions file the planner keeps beside the plans. It lists questions, not a plan, so it is never a pointer or a plan candidate.
const OPEN_QUESTIONS_FILE = 'open-questions.md';

function isOpenQuestionsFile(path) {
  return basename(path) === OPEN_QUESTIONS_FILE;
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
    const path = typeof named === 'string' && named !== '' ? absolutePath(directory, named) : null;
    return path !== null && !isOpenQuestionsFile(path) ? path : null;
  }
  if (toolName === 'Write' || toolName === 'Edit') {
    if (typeof input.file_path !== 'string' || input.file_path === '') return null;
    const filePath = absolutePath(directory, input.file_path);
    if (isOpenQuestionsFile(filePath)) return null;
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
  appendFileSync(file, `${JSON.stringify({ path, session_id: sessionId || '', branch: checkoutBranch(directory), recorded_at: new Date().toISOString() })}\n`);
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

// The plan files of a directory, newest first. Only regular files inside a plan directory count.
function plansIn(dir, realDirs) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found = [];
  for (const name of names) {
    if (!name.endsWith('.md') || isOpenQuestionsFile(name)) continue;
    const path = join(dir, name);
    if (!isPlanFile(path, realDirs)) continue;
    try {
      found.push({ path, mtimeMs: statSync(path).mtimeMs });
    } catch {
      // The file vanished between the listing and the stat.
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).map((entry) => entry.path);
}

// The plans of the configured plans directories that lie inside the project. The shared directory is never read here.
function configuredPlansInProject(directory, omcRoot, realDirs) {
  const projectPlans = resolve(omcRoot, 'plans');
  return planDirectories(directory, omcRoot)
    .filter((dir) => !dir.shared && isInside(directory, dir.path) && resolve(dir.path) !== projectPlans)
    .flatMap((dir) => plansIn(dir.path, realDirs));
}

// The sources in order: the active boulder plan, the plans of the pointers (newest first), the project's plans, the plans of a configured
// plans directory inside the project. The first candidate that is still offered wins: a finished or stale plan is passed over, so an open
// plan behind it is found. The deadline is checked between candidates; past it, nothing is offered.
function findLatestPlan(directory, omcRoot, pointers, deadline, maxAgeMs) {
  const realDirs = realPlanDirectories(directory, omcRoot);
  const sources = [
    () => [activeBoulderPlan(directory, omcRoot, realDirs)].filter((path) => path !== null),
    () => [...new Set(pointers.map((entry) => entry.path).filter((path) => !isOpenQuestionsFile(path) && isPlanFile(path, realDirs)).reverse())],
    () => plansIn(join(omcRoot, 'plans'), realDirs),
    () => configuredPlansInProject(directory, omcRoot, realDirs),
  ];
  for (const source of sources) {
    for (const path of source()) {
      if (Date.now() > deadline) return null;
      const plan = readOfferablePlan(path, maxAgeMs);
      if (plan !== null) return plan;
    }
  }
  return null;
}

function readOfferablePlan(path, maxAgeMs) {
  try {
    const plan = { path, content: readFileSync(path, 'utf-8'), mtimeMs: statSync(path).mtimeMs };
    return offerable(plan, maxAgeMs) ? plan : null;
  } catch {
    return null;
  }
}

// A step is a checkbox line, bulleted, numbered or indented.
const STEP_PREFIX = /^\s*(?:[-*]|\d+[.)])\s*/;

function countSteps(content) {
  const unchecked = content.match(/^\s*(?:[-*]|\d+[.)])\s*\[\s*\]/gm)?.length ?? 0;
  const checked = content.match(/^\s*(?:[-*]|\d+[.)])\s*\[[xX]\]/gm)?.length ?? 0;
  return { total: unchecked + checked, completed: checked };
}

function planTitle(content, path) {
  const heading = content.split('\n').find((line) => /^#\s+\S/.test(line));
  const title = heading ? heading.replace(/^#\s+/, '').trim() : basename(path, '.md');
  return title.slice(0, TITLE_MAX_CHARS);
}

const escapeEnvelope = (text) => text.replaceAll('</session-restore', '<\\/session-restore');

// The age in hours and the steps done.
function modifiedLine(mtimeMs, progress) {
  const hours = Math.floor(Math.max(0, Date.now() - mtimeMs) / HOUR_MS);
  const steps = progress.total > 0 ? `, ${progress.completed} of ${progress.total} steps done` : '';
  return `Modified: ${hours} h ago${steps}`;
}

// The next step: the first line under the "Następny krok" heading, else the first open step. Null when the plan names none.
function nextStepOf(content) {
  const lines = content.split('\n');
  const heading = lines.findIndex((line) => /^#{1,6}\s+Następny krok\s*$/.test(line));
  if (heading !== -1) {
    for (const text of lines.slice(heading + 1)) {
      if (/^#{1,6}\s/.test(text)) break;
      if (text.trim() !== '') return text.replace(STEP_PREFIX, '').trim().slice(0, TITLE_MAX_CHARS);
    }
  }
  const open = content.match(/^\s*(?:[-*]|\d+[.)])\s*\[ \]\s*(.+)$/m);
  return open ? open[1].trim().slice(0, TITLE_MAX_CHARS) : null;
}

// The default text: the plan name, its path, the next step and the age, up to SUMMARY_MAX_CHARS. The next step is dropped first when the
// text is too long. Null when even the name and the path do not fit.
function summaryText({ path, title, nextStep, mtimeMs, progress }) {
  const build = (step) => [
    '<session-restore kind="plan">',
    `Plan file: ${escapeEnvelope(path)}`,
    `Title: ${escapeEnvelope(title)}`,
    step === null ? null : `Next step: ${escapeEnvelope(step)}`,
    modifiedLine(mtimeMs, progress),
    READ_IT_CLOSING,
    '</session-restore>',
  ].filter((line) => line !== null).join('\n');
  const withStep = build(nextStep);
  if (withStep.length <= SUMMARY_MAX_CHARS) return withStep;
  const bare = build(null);
  return bare.length <= SUMMARY_MAX_CHARS ? bare : null;
}

// The plan with its content, up to FULL_MAX_CHARS. A longer plan keeps its headings and its beginning.
function fullPlanText({ path, content, mtimeMs, progress, nextStep }) {
  const head = [
    '<session-restore kind="plan">',
    '',
    '[PLAN FROM A PREVIOUS SESSION]',
    `Plan file: ${escapeEnvelope(path)}`,
    nextStep === null ? null : `Next step: ${escapeEnvelope(nextStep)}`,
    modifiedLine(mtimeMs, progress),
    '',
    '',
  ].filter((line) => line !== null).join('\n');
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

// A plan older than maxAgeMs, and a finished plan, is not offered.
function offerable(plan, maxAgeMs) {
  if (Date.now() - plan.mtimeMs > maxAgeMs) return false;
  const progress = countSteps(plan.content);
  return !(progress.total > 0 && progress.completed === progress.total);
}

// The start texts of a plan. The full plan is offered only when the plan was written on the current branch and has open steps;
// otherwise the summary alone.
function planTexts(plan, { sameBranch, maxAgeMs }) {
  if (!offerable(plan, maxAgeMs)) return { full: null, short: null };
  const progress = countSteps(plan.content);
  const open = progress.completed < progress.total;
  const nextStep = nextStepOf(plan.content);
  return {
    full: sameBranch && open ? fullPlanText({ ...plan, progress, nextStep }) : null,
    short: summaryText({
      path: plan.path,
      title: planTitle(plan.content, plan.path),
      nextStep,
      mtimeMs: plan.mtimeMs,
      progress,
    }),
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
  const maxAgeMs = source === 'clear' ? clearWindowMs(env) : STALE_PLAN_MS;
  const plan = findLatestPlan(directory, omcRoot, pointers, Date.now() + SOURCE_DEADLINE_MS, maxAgeMs);
  if (plan === null) return null;
  // A plan that the same session wrote is not offered back to it.
  const writer = pointers.findLast((entry) => entry.path === plan.path);
  if (writer?.session_id && writer.session_id === sessionId) return null;

  const sameBranch = writer?.branch != null && writer.branch === checkoutBranch(directory);
  const texts = planTexts(plan, { sameBranch, maxAgeMs });
  if (texts.full === null && texts.short === null) return null;
  return {
    id: 'plan-reminder',
    full: texts.full,
    short: texts.short,
    commit: () => commitPlanReminder(omcRoot, sessionId, plan.path),
  };
}
