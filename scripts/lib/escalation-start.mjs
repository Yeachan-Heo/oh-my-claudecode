/* global process, Buffer */
// SessionStart view of the open escalations (omc escalate; the store is src/notifications/escalation.ts).
//
// The view reads the state file and the escalation routes directly, so it needs no build. Re-escalating the stale entries needs the
// notification code in dist/: that runs in a detached child, after the view is built, the same way the
// session-start notification does. The view therefore shows the state as it was at this start; a raised
// severity shows at the next start.

import { existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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

// Re-escalates the stale entries in a detached child (dist/notifications/escalation.js); a failure changes nothing here.
function reescalateInBackground(file) {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot) return;
  const moduleUrl = pathToFileURL(join(pluginRoot, 'dist', 'notifications', 'escalation.js')).href;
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
    child.unref();
  } catch {
    // Re-escalation is best-effort and must never delay SessionStart.
  }
}

// The block for the open escalations (null when none), and the stale re-escalation started in the background.
export function escalationStartContext({ stateRoot }) {
  const file = escalationStorePathFor(stateRoot);
  if (!existsSync(file)) return null;
  const block = escalationBlock(file, inboxSeveritiesOf(readConfig()));
  reescalateInBackground(file);
  return block;
}
