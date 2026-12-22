/* global process, Buffer */
// SessionStart view of the open escalations (omc escalate; the store is src/notifications/escalation.ts).
//
// The view reads the state file and the escalation routes directly, so it needs no build. Re-escalating the stale entries needs the
// notification code in dist/: that runs in a detached child, after the view is built, the same way the
// session-start notification does. The view therefore shows the state as it was at this start; a raised
// severity shows at the next start.

import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getClaudeConfigDir } from './config-dir.mjs';

export const ESCALATION_BLOCK_LIMIT_BYTES = 600;

const SEVERITY_ORDER = ['CRITICAL', 'HIGH', 'MEDIUM'];
const MESSAGE_CHARS = 120;
const SOURCE_CHARS = 40;

export function escalationStorePathFor(stateRoot) {
  return join(stateRoot, 'state', 'escalations.json');
}

// Severities whose route list names `inbox`, from the escalation section of .omc-config.json. Without a configured list the
// defaults apply (src/notifications/escalation.ts DEFAULT_ROUTES): every severity routes to the inbox.
export function inboxSeveritiesOf(config) {
  const routes = config?.escalation?.routes;
  return SEVERITY_ORDER.filter((severity) => {
    const configured = routes?.[severity.toLowerCase()];
    return !Array.isArray(configured) || configured.includes('inbox');
  });
}

function readConfig() {
  try {
    return JSON.parse(readFileSync(join(getClaudeConfigDir(), '.omc-config.json'), 'utf8'));
  } catch {
    return null;
  }
}

// One line of text, without the characters that could close the wrapping tag.
function oneLine(value, limit) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/[<>]/g, '');
  return Array.from(text).slice(0, limit).join('');
}

function openEscalations(file, inboxSeverities) {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const list = Array.isArray(parsed?.escalations) ? parsed.escalations : [];
  // Open means not closed and not acknowledged: an acknowledged entry is no longer waiting for the user.
  return list.filter((entry) => entry && typeof entry.id === 'string' && !entry.closed_at && !entry.acked_at && inboxSeverities.includes(entry.severity));
}

// The block for the open entries on the inbox route, grouped by severity, HIGH before MEDIUM. Null when none is open.
// Rows that do not fit the limit are replaced by one line that says how many more there are.
export function escalationBlock(file, inboxSeverities = SEVERITY_ORDER) {
  const open = openEscalations(file, inboxSeverities);
  if (open.length === 0) return null;
  const sorted = [...open].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity)
    || String(a.created_at).localeCompare(String(b.created_at)));
  const rows = sorted.map((entry) => ({
    severity: entry.severity,
    text: `- ${oneLine(entry.id, 64)} ${oneLine(entry.message, MESSAGE_CHARS)} (source: ${oneLine(entry.source, SOURCE_CHARS)})`,
  }));
  const head = `Unacknowledged escalations: ${open.length}. Acknowledge with: omc escalate ack ID`;
  const render = (count) => {
    const lines = [];
    let current = null;
    for (const row of rows.slice(0, count)) {
      if (row.severity !== current) {
        lines.push(row.severity);
        current = row.severity;
      }
      lines.push(row.text);
    }
    if (count < rows.length) lines.push(`... ${rows.length - count} more: omc escalate list`);
    return [head, ...lines].join('\n');
  };
  const wrap = (body) => `<session-restore>\n\n[ESCALATIONS]\n${body}\n\n</session-restore>\n\n---\n`;
  const size = (count) => Buffer.byteLength(wrap(render(count)), 'utf8');
  let count = 0;
  while (count < rows.length && size(count + 1) <= ESCALATION_BLOCK_LIMIT_BYTES) count += 1;
  return wrap(render(count));
}

// Re-escalation raises an unacknowledged, unclosed MEDIUM or HIGH entry (CRITICAL is the last level), with re-escalations left,
// that has not been raised for the stale threshold. The same rules as reescalateStale (src/notifications/escalation.ts), so the
// detached child is started only when it has an entry to raise.
const RAISABLE_SEVERITIES = ['MEDIUM', 'HIGH'];
const DEFAULT_STALE_THRESHOLD_MINUTES = 240;
const DEFAULT_MAX_REESCALATIONS = 2;
const PENDING_RAISE_LEASE_MS = 60 * 60_000;

function wholeNumberOr(value, min, fallback) {
  return Number.isSafeInteger(value) && value >= min ? value : fallback;
}

function processIsZombie(pid) {
  if (process.platform !== 'linux') return false;
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = statText.lastIndexOf(')');
    if (end < 0) return false;
    const state = statText.slice(end + 2).split(' ')[0];
    return state === 'Z' || state === 'X';
  } catch {
    return false;
  }
}

function processStartMs(pid) {
  if (process.platform === 'linux') {
    try {
      const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = statText.lastIndexOf(')');
      if (end < 0) return null;
      const fields = statText.slice(end + 2).split(' ');
      const startTicks = Number(fields[19]);
      const procStat = readFileSync('/proc/stat', 'utf8');
      const btimeMatch = procStat.match(/^btime\s+(\d+)/m);
      const btime = btimeMatch ? Number(btimeMatch[1]) : NaN;
      if (!Number.isFinite(startTicks) || !Number.isFinite(btime)) return null;
      return btime * 1000 + (startTicks * 1000) / 100;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
      }).trim();
      const started = Date.parse(out);
      return Number.isFinite(started) ? started : null;
    } catch {
      return null;
    }
  }
  return null;
}

function pendingRaiseIsLive(marker) {
  if (!marker || typeof marker !== 'object') return false;
  if (typeof marker.token !== 'string' || typeof marker.started_at !== 'string') return false;
  const started = Date.parse(marker.started_at);
  if (!Number.isFinite(started) || Date.now() - started > PENDING_RAISE_LEASE_MS) return false;
  if (typeof marker.pid !== 'number' || !Number.isSafeInteger(marker.pid) || marker.pid <= 0) return false;
  if (processIsZombie(marker.pid)) return false;
  const processStarted = processStartMs(marker.pid);
  if (processStarted !== null && started + 2_000 < processStarted) return false;
  try {
    process.kill(marker.pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function hasStaleEntry(file, config, now = Date.now()) {
  const section = config?.escalation && typeof config.escalation === 'object' ? config.escalation : {};
  const thresholdMs = wholeNumberOr(section.stale_threshold_minutes, 1, DEFAULT_STALE_THRESHOLD_MINUTES) * 60_000;
  const maxRaises = wholeNumberOr(section.max_reescalations, 0, DEFAULT_MAX_REESCALATIONS);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  const list = Array.isArray(parsed?.escalations) ? parsed.escalations : [];
  return list.some((entry) => {
    if (!entry || entry.acked_at || entry.closed_at) return false;
    if (entry.pending_raise) return !pendingRaiseIsLive(entry.pending_raise);
    if (!RAISABLE_SEVERITIES.includes(entry.severity)) return false;
    if (entry.reescalation_count >= maxRaises) return false;
    return now - Date.parse(entry.last_escalated_at) > thresholdMs;
  });
}

// Re-escalates the stale entries in a detached child (dist/notifications/index.js); a failure changes nothing here.
// Standalone installs have no CLAUDE_PLUGIN_ROOT: the installer bridge imports this module from the package root,
// so dist resolves beside the helper module.
function reescalateModuleUrl() {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  return pluginRoot
    ? pathToFileURL(join(pluginRoot, 'dist', 'notifications', 'index.js')).href
    : new URL('../../dist/notifications/index.js', import.meta.url).href;
}

function reescalateInBackground(file) {
  const moduleUrl = reescalateModuleUrl();
  if (!existsSync(fileURLToPath(moduleUrl))) return;
  const childSource = `import(${JSON.stringify(moduleUrl)})\n`
    + `  .then(({ reescalateStale }) => reescalateStale(${JSON.stringify(file)}))\n`
    + `  .catch(() => {});`;
  try {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    // Spawn failures such as EMFILE or EAGAIN arrive as an 'error' event, not as a throw: nothing may escape into the hook.
    child.on('error', () => {});
    child.unref();
  } catch {
    // Re-escalation is best-effort and must never delay SessionStart.
  }
}

// The block for the open escalations (null when none), and the stale re-escalation started in the background.
export function escalationStartContext({ stateRoot }) {
  const file = escalationStorePathFor(stateRoot);
  if (!existsSync(file)) return null;
  const config = readConfig();
  const block = escalationBlock(file, inboxSeveritiesOf(config));
  if (hasStaleEntry(file, config)) reescalateInBackground(file);
  return block;
}
