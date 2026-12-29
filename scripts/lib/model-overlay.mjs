// Model-specific behavior overlay (opt-in: OMC_MODEL_OVERLAY=1).
//
// The overlay text for a model family comes from templates/model-overlays/index.json. A user file with the same
// name in ~/.omc/model-overlays/ replaces the shipped text. Blocks use the shared SessionStart budget (start-blocks.mjs).
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync, ensureDirSync } from './atomic-write.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(MODULE_DIR, '..', '..');
const DEFAULT_TEMPLATE_DIR = join(PLUGIN_ROOT, 'templates', 'model-overlays');
const AGENTS_DIR = join(PLUGIN_ROOT, 'agents');

const OVERLAY_TEXT_LIMIT = 1000;
const SHORT_LINE_LIMIT = 200;
const SUBAGENT_RECORD_TTL_MS = 60_000;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SAFE_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

/** @deprecated The OMC_MODEL_OVERLAY switch is deprecated. Removed in the next major; see docs/MIGRATION.md. */
export function isModelOverlayEnabled() {
  return process.env.OMC_MODEL_OVERLAY === '1';
}

// Index entries: { name, pattern, file, role } with role "main" or "subagent". A model id or alias matches the first
// entry of the role whose pattern matches. A corrupt or invalid index matches nothing.
function loadIndex(templateDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(templateDir, 'index.json'), 'utf-8'));
    if (!parsed || !Array.isArray(parsed.overlays)) return [];
    return parsed.overlays.filter((e) =>
      e && typeof e.name === 'string' && typeof e.pattern === 'string' && typeof e.file === 'string'
      && SAFE_NAME.test(e.name) && /^[A-Za-z0-9_.-]+\.md$/.test(e.file)
      && (e.role === 'main' || e.role === 'subagent'));
  } catch {
    return [];
  }
}

export function matchOverlay(modelIdOrAlias, role, { templateDir = DEFAULT_TEMPLATE_DIR } = {}) {
  const model = String(modelIdOrAlias || '');
  if (!model) return [];
  return loadIndex(templateDir).filter((e) => {
    if (e.role !== role) return false;
    try {
      return new RegExp(e.pattern, 'i').test(model);
    } catch {
      return false;
    }
  });
}

// The text for an overlay name and role: the user file in ~/.omc/model-overlays wins over the shipped file.
export function overlayText(name, role, { templateDir = DEFAULT_TEMPLATE_DIR } = {}) {
  const entry = loadIndex(templateDir).find((e) => e.name === name && e.role === role);
  if (!entry) return null;
  for (const path of [join(homedir(), '.omc', 'model-overlays', entry.file), join(templateDir, entry.file)]) {
    if (!existsSync(path)) continue;
    try {
      return { text: readFileSync(path, 'utf-8').trim().slice(0, OVERLAY_TEXT_LIMIT), file: path };
    } catch {
      return null;
    }
  }
  return null;
}

// full: the block text (at most OVERLAY_TEXT_LIMIT characters of overlay text). short: one line with the name and path.
export function buildBlock(name, role, options = {}) {
  const found = overlayText(name, role, options);
  if (!found) return null;
  const full = `<model-overlay name="${name}">\n${found.text}\n</model-overlay>`;
  const short = `<model-overlay name="${name}" path="${found.file}">`.slice(0, SHORT_LINE_LIMIT);
  return { id: `model-overlay:${name}`, full, short };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  ensureDirSync(dirname(path));
  atomicWriteFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function sessionDirFor(omcRoot, sessionId) {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID.test(sessionId)) return null;
  return join(omcRoot, 'state', 'sessions', sessionId);
}

export function readMarker(sessionDir) {
  const marker = readJson(join(sessionDir, 'model-overlay.json'));
  return marker && typeof marker.name === 'string' ? marker : null;
}

// Records the overlay name the session carries. Called only after the final SessionStart context carries the block.
export function commitOverlay(sessionDir, name) {
  writeJson(join(sessionDir, 'model-overlay.json'), { name });
}

// Returns a block for SessionStart, or null. On resume the block is skipped when the marker names the same overlay.
export function prepareOverlay({ sessionDir, source, model, role, templateDir }) {
  const [entry] = matchOverlay(model, role, { templateDir: templateDir ?? DEFAULT_TEMPLATE_DIR });
  if (!entry) return null;
  if (source === 'resume' && readMarker(sessionDir)?.name === entry.name) return null;
  const block = buildBlock(entry.name, role, { templateDir: templateDir ?? DEFAULT_TEMPLATE_DIR });
  if (!block) return null;
  return { ...block, commit: () => commitOverlay(sessionDir, entry.name) };
}

// Host model record: the model last seen by SessionStart or PostModelSwitch, keyed by the host process pid.
// /clear keeps the host process but may omit the model field, so the record carries the model across that.
function readBootId() {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

function hostModelPath(stateDir, pid) {
  return join(stateDir, `host-model-${pid}.json`);
}

// The host process pid: OMC_SESSION_OWNER_PID when it is a valid pid, otherwise the parent process.
export function resolveSessionOwnerPid() {
  const configured = Number(process.env.OMC_SESSION_OWNER_PID);
  return Number.isSafeInteger(configured) && configured > 1 ? configured : process.ppid;
}

// Model for a SessionStart: the input model, else the host-model record of this host process, else the fallback.
export function resolveStartModel(data, stateDir, fallbackModel) {
  const input = typeof data?.model === 'string' ? data.model.trim() : '';
  if (input) return input;
  return readHostModel(stateDir, resolveSessionOwnerPid()) || fallbackModel || '';
}

export function writeHostModel(stateDir, pid, model) {
  writeJson(hostModelPath(stateDir, pid), { model, pid, boot_id: readBootId(), at: new Date().toISOString() });
}

// '' when no record exists or the record belongs to an earlier boot.
export function readHostModel(stateDir, pid) {
  const record = readJson(hostModelPath(stateDir, pid));
  if (!record || record.boot_id !== readBootId() || typeof record.model !== 'string') return '';
  return record.model;
}

// Session model record for other hooks, which read its `model` field.
export function writeSessionModel(sessionDir, model) {
  writeJson(join(sessionDir, 'session-model.json'), { model, at: new Date().toISOString() });
}

// The model the session record names; '' when there is none.
export function readSessionModel(sessionDir) {
  const record = sessionDir ? readJson(join(sessionDir, 'session-model.json')) : null;
  return typeof record?.model === 'string' ? record.model : '';
}

// SessionStart and PostModelSwitch record the session model for the model overlay and for the task-list start notice (native mode).
export function recordsSessionModel() {
  return isModelOverlayEnabled() || process.env.OMC_TASK_LIST_EAGER === 'native';
}

// Model chosen for an Agent call, keyed by the agent type. Read by the subagent start hook within a short window.
const AGENT_MODELS_FILE = 'agent-models.json';

export function rememberAgentCallModel(sessionDir, agentType, model, now = Date.now()) {
  if (!/^[A-Za-z0-9_-]+$/.test(agentType) || !model) return;
  const path = join(sessionDir, AGENT_MODELS_FILE);
  const records = readJson(path) || {};
  records[agentType] = { model, at: now };
  writeJson(path, records);
}

function frontmatterModel(agentType) {
  if (!/^[A-Za-z0-9_-]+$/.test(agentType)) return null;
  try {
    const text = readFileSync(join(AGENTS_DIR, `${agentType}.md`), 'utf-8');
    const frontmatter = text.match(/^---\n([\s\S]*?)\n---/);
    const model = frontmatter?.[1].match(/^model:\s*(\S+)\s*$/m);
    return model ? model[1] : null;
  } catch {
    return null;
  }
}

// Subagent overlay: the recorded Agent call model when it is fresh, otherwise the agent's frontmatter alias. A stale
// recorded model that names a different overlay than the alias yields no overlay.
export function subagentOverlay({ sessionDir, agentType, now = Date.now(), templateDir }) {
  const options = { templateDir: templateDir ?? DEFAULT_TEMPLATE_DIR };
  const alias = frontmatterModel(agentType);
  const recorded = readJson(join(sessionDir, AGENT_MODELS_FILE))?.[agentType];
  let model = alias;
  if (recorded && typeof recorded.model === 'string' && typeof recorded.at === 'number') {
    if (now - recorded.at <= SUBAGENT_RECORD_TTL_MS) {
      model = recorded.model;
    } else if (alias) {
      const recordedOverlay = matchOverlay(recorded.model, 'subagent', options)[0]?.name;
      const aliasOverlay = matchOverlay(alias, 'subagent', options)[0]?.name;
      if (recordedOverlay !== aliasOverlay) return null;
    }
  }
  const [entry] = matchOverlay(model, 'subagent', options);
  if (!entry) return null;
  return buildBlock(entry.name, 'subagent', options);
}
