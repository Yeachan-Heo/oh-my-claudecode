/* global process */
/**
 * Chart of a subagent's progress (the report_metric tool). Holds the shape check shared by the tool and the PostToolUse
 * hook, the cleaning of the text that is saved, the writer of the file of an agent and the reader the HUD uses.
 * File: <omcRoot>/state/sessions/<session>/metrics/<agent_id|main>.json, written under an exclusive lock (withAgentLock), so
 * parallel report_metric calls keep each other's charts.
 */
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';

export const REPORT_METRIC_TITLE_MAX = 80;
export const REPORT_METRIC_LABEL_MAX = 32;
export const REPORT_METRIC_ROWS_MAX = 8;
export const REPORT_METRIC_CHARTS_MAX = 4;
const MINUTE_MS = 60_000;
// An agent's charts leave the HUD 10 minutes after the agent completed (a running agent: 30 minutes after its last update), and
// the main thread's 30 minutes after its last update.
export const REPORT_METRIC_AGENT_TTL_MS = 10 * MINUTE_MS;
export const REPORT_METRIC_MAIN_TTL_MS = 30 * MINUTE_MS;
// Files of a session that ended, or that were last written this long ago, are removed at session end.
export const REPORT_METRIC_RETENTION_MS = 14 * 24 * 60 * MINUTE_MS;
export const REPORT_METRIC_RECORD_VERSION = 1;
export const REPORT_METRIC_FILE_MAX_BYTES = 256 * 1024;
const MAIN = 'main';
const SESSION_ID = /^(?!\.)[A-Za-z0-9._-]{1,200}$/;
const AGENT_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TOOL_NAME = /^mcp__(?:plugin_oh-my-claudecode_)?t__report_metric$/;

const textOk = (text, max) => typeof text === 'string' && text.length <= max && text.trim() !== '';

// The shape of a call: a title of 1 to 80 characters, 1 to 8 rows, each with a label of 1 to 32 characters and a finite
// non-negative value. Returns the chart, or null for any other shape. Lengths are checked before a row is read, so a call
// with a huge list is refused without being walked.
export function checkChart(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  if (!textOk(input.title, REPORT_METRIC_TITLE_MAX)) return null;
  const rows = input.rows;
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > REPORT_METRIC_ROWS_MAX) return null;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    if (!textOk(row.label, REPORT_METRIC_LABEL_MAX)) return null;
    if (typeof row.value !== 'number' || !Number.isFinite(row.value) || row.value < 0) return null;
  }
  return { title: input.title, rows: rows.map((row) => ({ label: row.label, value: row.value })) };
}

// Escape sequences go first (a CSI or OSC sequence, or a two-character escape), then the remaining control characters.
// Only then is the text cut, so the length limit applies to what is shown.
// eslint-disable-next-line no-control-regex
const ESCAPE_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/g;
export function cleanText(text, max) {
  return text.replace(ESCAPE_SEQUENCE, '').replace(CONTROL_CHARACTER, '').slice(0, max);
}

// The chart as it is saved: cleaned, and refused when nothing printable is left of its title or a label.
export function sanitizeChart(chart) {
  const title = cleanText(chart.title, REPORT_METRIC_TITLE_MAX);
  const rows = chart.rows.map((row) => ({ label: cleanText(row.label, REPORT_METRIC_LABEL_MAX), value: row.value }));
  if (title.trim() === '' || rows.some((row) => row.label.trim() === '')) return null;
  return { title, rows };
}

// The name of the file of an agent: main when the call has no agent_id, otherwise the id itself. An id outside the safe
// pattern gives null, so no file is written for it.
export function metricKey(agentId) {
  if (agentId === undefined || agentId === null || agentId === '') return MAIN;
  const id = String(agentId);
  return AGENT_ID.test(id) ? id : null;
}

export const metricsDir = (omcRoot, sessionId) => join(omcRoot, 'state', 'sessions', sessionId, 'metrics');

// The read-merge-write of one agent's file runs under <file>.lock, created exclusively. A lock older than LOCK_STALE_MS belongs
// to a writer that stopped, and is removed. A lock still held after LOCK_WAIT_MS refuses the write: nothing is stored.
const LOCK_STALE_MS = 5_000;
const LOCK_WAIT_MS = 2_000;
const LOCK_RETRY_MS = 10;

async function withAgentLock(path, work) {
  const lock = `${path}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
      } catch {
        // the holder released the lock, or another writer removed it first
      }
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try {
    work();
    return true;
  } finally {
    rmSync(lock, { force: true });
  }
}

// The charts an agent's file holds, in call order. A missing, oversized or damaged file holds none: the next call starts it again.
function readStoredCharts(path) {
  try {
    if (statSync(path).size > REPORT_METRIC_FILE_MAX_BYTES) return [];
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (!record || !Array.isArray(record.charts)) return [];
    return record.charts.map((chart) => checkChart(chart)).filter(Boolean);
  } catch {
    return [];
  }
}

// A chart with the same title replaces the stored one and becomes the newest; past REPORT_METRIC_CHARTS_MAX the oldest falls out.
export function mergeCharts(stored, chart) {
  const kept = stored.filter((old) => old.title !== chart.title);
  return [...kept, chart].slice(-REPORT_METRIC_CHARTS_MAX);
}

// Hook side: stores the chart of a report_metric call. Returns true when the file was written. A call of another tool, a
// refused shape, an unsafe session or agent id, or a failed write stores nothing and never throws.
export async function recordReportMetric(data, now = Date.now()) {
  try {
    const toolName = typeof data?.tool_name === 'string' ? data.tool_name : '';
    if (!TOOL_NAME.test(toolName)) return false;
    const chart = checkChart(data.tool_input);
    if (!chart) return false;
    const sessionId = data.session_id || data.sessionId;
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false;
    const key = metricKey(data.agent_id ?? data.agentId);
    if (key === null) return false;
    const saved = sanitizeChart(chart);
    if (!saved) return false;
    const omcRoot = await resolveOmcStateRoot(typeof data.cwd === 'string' && data.cwd ? data.cwd : (data.directory || process.cwd()));
    const dir = metricsDir(omcRoot, sessionId);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${key}.json`);
    return await withAgentLock(path, () => {
      const record = { version: REPORT_METRIC_RECORD_VERSION, agent: key, updated_at: now, charts: mergeCharts(readStoredCharts(path), saved) };
      atomicWriteFileSync(path, JSON.stringify(record, null, 1));
    });
  } catch {
    return false;
  }
}

// HUD side: the agents whose charts are still shown. completedAtOf(agent) answers from the subagent tracker: the completion
// time in ms for an agent that completed, null for an agent the tracker lists as running, undefined for an agent it does not
// list (pruned from its completed list). A completed agent's charts leave 10 minutes after it completed. A running agent is
// judged by its last chart update against the main thread's window, so it stays while it reports and cannot keep a chart
// for the rest of the session. An agent the tracker does not list is judged by its last update against the agent window.
export function selectVisibleCharts(agents, now, completedAtOf) {
  return agents.filter((entry) => {
    if (entry.agent === MAIN) return now - entry.updated_at <= REPORT_METRIC_MAIN_TTL_MS;
    const tracked = completedAtOf(entry.agent);
    if (tracked === null) return now - entry.updated_at <= REPORT_METRIC_MAIN_TTL_MS;
    return now - (tracked ?? entry.updated_at) <= REPORT_METRIC_AGENT_TTL_MS;
  });
}

// Session end: the metrics of the session that ends are removed with it.
export function removeSessionReportMetrics(sessionDir) {
  rmSync(join(sessionDir, 'metrics'), { recursive: true, force: true });
}

// Session end, every session: files not written for REPORT_METRIC_RETENTION_MS are removed, and so is the metrics directory
// once it is empty. Returns the number of files removed.
export function pruneReportMetricFiles(sessionDir, now = Date.now(), maxAgeMs = REPORT_METRIC_RETENTION_MS) {
  const dir = join(sessionDir, 'metrics');
  let removed = 0;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > maxAgeMs) {
        unlinkSync(path);
        removed += 1;
      }
    } catch {
      // a file that cannot be removed is left for the next session end
    }
  }
  try {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    // the directory is not empty or is gone
  }
  return removed;
}

// Reader side (HUD): the charts of each agent of a session, the main thread first. Files that are too large, unreadable or
// not in the record shape are skipped; no chart that the writer would refuse is returned.
export function readReportMetricCharts(omcRoot, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return [];
  const dir = metricsDir(omcRoot, sessionId);
  let names;
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const agents = [];
  for (const name of names) {
    try {
      const path = join(dir, name);
      if (statSync(path).size > REPORT_METRIC_FILE_MAX_BYTES) continue;
      const record = JSON.parse(readFileSync(path, 'utf8'));
      if (!record || typeof record !== 'object' || record.version !== REPORT_METRIC_RECORD_VERSION) continue;
      if (typeof record.agent !== 'string' || typeof record.updated_at !== 'number' || !Array.isArray(record.charts)) continue;
      const charts = record.charts.map((chart) => checkChart(chart)).filter(Boolean);
      if (charts.length > 0) agents.push({ agent: record.agent, updated_at: record.updated_at, charts });
    } catch {
      // an unreadable file is skipped
    }
  }
  return agents.sort((a, b) => (a.agent === MAIN ? -1 : b.agent === MAIN ? 1 : a.agent.localeCompare(b.agent)));
}
