// Quota planning horizon (E12-07). When the quota is tight, the agent gets a short bounded packet: the core goal, up to five next
// goals and the quota state, marked as a recommendation. The order of work stays the agent's decision. The idea and the packet
// shape come from loopx's quota_planning_horizon_v0 (Apache-2.0, docs/reference/protocols/quota-planning-horizon-v0.md). Read-only:
// it reads the session HUD statusline cache and the usage cache, never the network. Switch: OMC_QUOTA_HORIZON=1 (default off).

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';
import { readRegularFile } from './regular-file.mjs';

const MAX_STALE_MS = 15 * 60 * 1000;
const PACKET_MAX_BYTES = 700;
const NEXT_LIMIT = 5;
const ATTENTION_LIMIT = 3;
const CORE_GOAL_CHARS = 100;
const GOAL_ID_CHARS = 40;
const TIGHT_FIVE_HOUR_PERCENT = 70;
const TIGHT_WEEK_PERCENT = 85;
const CRITICAL_PERCENT = 90;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const ADVICE = {
  ample: 'Quota is ample; no change to the plan is needed.',
  tight: 'Stay on the core goal and keep each step small; open no new line of work until the quota resets.',
  critical: 'Finish the active story to its evidence, save the state, and leave the rest for the next quota window.',
};

/** The switch: only OMC_QUOTA_HORIZON=1 turns the horizon on. */
export function quotaHorizonEnabled(env = process.env) {
  return String(env.OMC_QUOTA_HORIZON ?? '').trim() === '1';
}

/** The session id the HUD itself would use: the first non-empty of the session-id variables (the host sets CLAUDE_CODE_SESSION_ID in Bash), else ''. */
export function sessionIdFromEnv(env = process.env) {
  for (const name of ['CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID']) {
    const value = String(env[name] ?? '').trim();
    if (value) return value;
  }
  return '';
}

function percentOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}

// A reset time in epoch seconds (the statusline), epoch milliseconds (above 1e12) or an ISO string (the usage cache).
function resetMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? (Math.abs(value) < 1e12 ? value * 1000 : value) : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return resetMs(numeric);
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function snapshotOf(fiveHour, week, resetsAt, source) {
  const fiveHourPct = percentOf(fiveHour);
  const weekPct = percentOf(week);
  // A reading with only one of the two percentages is still a reading: a critical week must not be dropped for a missing five-hour value.
  if (fiveHourPct === null && weekPct === null) return null;
  return { fiveHourPct, weekPct, resetsAtMs: resetMs(resetsAt), source };
}

function readHudSnapshot(omcRoot, sessionId, now) {
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;
  const file = join(omcRoot, 'state', 'sessions', sessionId, 'hud-stdin-cache.json');
  try {
    if (now - statSync(file).mtimeMs > MAX_STALE_MS) return null;
    const limits = JSON.parse(readRegularFile(file))?.rate_limits;
    return snapshotOf(limits?.five_hour?.used_percentage, limits?.seven_day?.used_percentage, limits?.five_hour?.resets_at, 'hud');
  } catch {
    return null;
  }
}

// When the cache last held data from the API. A rate-limited entry keeps the data and lastSuccessAt of its last success and only takes a new
// timestamp, so its data is as old as lastSuccessAt.
function freshAt(cache) {
  return typeof cache?.lastSuccessAt === 'number' ? cache.lastSuccessAt : cache?.timestamp;
}

function readUsageCacheSnapshot(now) {
  const dir = join(getClaudeConfigDir(), 'plugins', 'oh-my-claudecode');
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  let newest = null;
  for (const name of names) {
    if (!/^\.usage-cache-.+\.json$/.test(name)) continue;
    let cache;
    try {
      cache = JSON.parse(readRegularFile(join(dir, name)));
    } catch {
      continue;
    }
    const at = freshAt(cache);
    if (typeof at === 'number' && (newest === null || at > freshAt(newest))) newest = cache;
  }
  if (newest === null || now - freshAt(newest) > MAX_STALE_MS) return null;
  const data = newest.data;
  return snapshotOf(data?.fiveHourPercent, data?.weeklyPercent, data?.fiveHourResetsAt, 'usage');
}

/**
 * The quota state: the session HUD statusline cache first (fresh by mtime), then the newest usage cache (fresh by its timestamp).
 * Both are read without the network. A source older than 15 minutes is no source.
 */
export function readUsageSnapshot({ omcRoot, sessionId = sessionIdFromEnv(), now = Date.now() }) {
  const hud = readHudSnapshot(omcRoot, sessionId, now);
  // A HUD reading with the five-hour figure wins.
  if (hud !== null && hud.fiveHourPct !== null) return hud;
  const usage = readUsageCacheSnapshot(now);
  if (hud === null || usage === null) return usage ?? hud;
  // A HUD reading with only the week figure keeps it, and the usage cache supplies the five-hour figure. The week is the higher of the two,
  // so a critical week from the session is not replaced by a calmer or older one from the cache.
  const weeks = [hud.weekPct, usage.weekPct].filter((pct) => pct !== null);
  return { ...usage, weekPct: Math.max(...weeks), source: hud.source };
}

/** The ultragoal goals of the legacy layout, `.omc/ultragoal/goals.json`. A missing or unreadable file has no goals. */
export function readGoals(omcRoot) {
  try {
    const plan = JSON.parse(readRegularFile(join(omcRoot, 'ultragoal', 'goals.json')));
    return Array.isArray(plan?.goals)
      ? plan.goals.filter((goal) => typeof goal?.id === 'string' && typeof goal?.status === 'string')
      : [];
  } catch {
    return [];
  }
}

function postureOf({ fiveHourPct, weekPct }) {
  if ((fiveHourPct ?? 0) >= CRITICAL_PERCENT || (weekPct ?? 0) >= CRITICAL_PERCENT) return 'critical';
  if ((fiveHourPct ?? 0) >= TIGHT_FIVE_HOUR_PERCENT || (weekPct ?? 0) >= TIGHT_WEEK_PERCENT) return 'tight';
  return 'ample';
}

function clip(text, chars) {
  return text.length > chars ? `${text.slice(0, chars - 3)}...` : text;
}

function composePacket(head, optional, tail) {
  return [...head, ...optional, ...tail].join('\n');
}

/**
 * The packet for one snapshot and the goals. Posture is ample below the tight thresholds; the basis is a hash of the posture and
 * the goal ids with their statuses, so it changes with the posture or the goals and not with every percentage point.
 */
export function buildHorizon({ snapshot, goals, now = Date.now() }) {
  const posture = postureOf(snapshot);
  const basis = createHash('sha256')
    .update(JSON.stringify([posture, goals.map((goal) => [goal.id, goal.status])]))
    .digest('hex')
    .slice(0, 12);
  const active = goals.find((goal) => goal.status === 'in_progress');
  const next = goals.filter((goal) => goal.status === 'pending').slice(0, NEXT_LIMIT);
  const attention = goals.filter((goal) => goal.status === 'failed' || goal.status === 'review_blocked').slice(0, ATTENTION_LIMIT);
  const resets = snapshot.resetsAtMs === null
    ? ''
    : ` (resets in ${Math.max(0, Math.round((snapshot.resetsAtMs - now) / 60000))} min)`;
  const week = snapshot.weekPct === null ? '' : ` | week ${Math.round(snapshot.weekPct)}%`;
  const fiveHour = snapshot.fiveHourPct === null ? '' : ` | 5h ${Math.round(snapshot.fiveHourPct)}%${resets}`;
  const head = [
    '[QUOTA HORIZON] Recommendation only; the order of work stays your decision.',
    `Quota: ${posture}${fiveHour}${week}`,
    `Core goal: ${active ? clip(`${active.id} ${active.title ?? ''}`.trim(), CORE_GOAL_CHARS) : 'none in progress'}`,
  ];
  const tail = [ADVICE[posture], `basis: ${basis}`];
  const optional = [
    next.length > 0 ? `Next: ${next.map((goal) => clip(goal.id, GOAL_ID_CHARS)).join(', ')}` : null,
    attention.length > 0 ? `Attention: ${attention.map((goal) => clip(goal.id, GOAL_ID_CHARS)).join(', ')}` : null,
  ].filter(Boolean);
  // The optional lines go first to be dropped when the packet would exceed its budget: attention, then next.
  let kept = optional;
  let text = composePacket(head, kept, tail);
  while (kept.length > 0 && Buffer.byteLength(text, 'utf8') > PACKET_MAX_BYTES) {
    kept = kept.slice(0, -1);
    text = composePacket(head, kept, tail);
  }
  return { posture, basis, text };
}

/** The packet for the current quota state and the legacy ultragoal goals, or null without any quota state. */
export function currentHorizon({ omcRoot, sessionId = sessionIdFromEnv(), now = Date.now() }) {
  const snapshot = readUsageSnapshot({ omcRoot, sessionId, now });
  return snapshot ? buildHorizon({ snapshot, goals: readGoals(omcRoot), now }) : null;
}

function sentBasis(statePath) {
  try {
    const sent = JSON.parse(readRegularFile(statePath));
    return typeof sent?.basis === 'string' ? sent.basis : null;
  } catch {
    return null;
  }
}

// The record of what a session was sent: one per session, so a new session in the same project gets the packet too.
function sentPath(omcRoot, sessionId) {
  return join(omcRoot, 'state', 'sessions', SESSION_ID_PATTERN.test(sessionId) ? sessionId : 'no-session', 'quota-horizon.json');
}

/**
 * The text a hook adds to the context, as { text, commit() }, or null when there is nothing to add: the switch is off, the posture is ample (which clears the record), or
 * the basis was already sent in this session. The record of the send is written by commit(), which the hook calls once the text is in the
 * context it answers with. A text the hook drops (a context budget, an error before the answer) is not recorded and goes out again.
 */
export function quotaHorizonNote({ omcRoot, sessionId = sessionIdFromEnv(), now = Date.now(), env = process.env }) {
  if (!quotaHorizonEnabled(env)) return null;
  const horizon = currentHorizon({ omcRoot, sessionId, now });
  if (!horizon) return null;
  const statePath = sentPath(omcRoot, sessionId);
  // Ample clears the record: a tight posture after it sends its packet again, also when its basis is the one sent before.
  if (horizon.posture === 'ample') {
    try {
      rmSync(statePath, { force: true });
    } catch {
      // The record stays; a later tight posture sends its packet only when its basis differs.
    }
    return null;
  }
  if (sentBasis(statePath) === horizon.basis) return null;
  return {
    text: horizon.text,
    commit() {
      try {
        mkdirSync(dirname(statePath), { recursive: true });
        atomicWriteFileSync(statePath, `${JSON.stringify({ basis: horizon.basis, sentAt: new Date(now).toISOString() })}\n`);
      } catch {
        // The packet went out; without the record the next prompt sends it again.
      }
    },
  };
}
