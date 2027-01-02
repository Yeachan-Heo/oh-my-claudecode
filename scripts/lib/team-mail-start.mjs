// SessionStart block: the team work that waits in this project. A team shows when its leader has unread reports or open questions
// from the last 14 days, and when its completed tasks carry a result from the same window. A finished result is shown once: the
// newest one shown is recorded per team in state/team/<team>/start-notice.json, and the next start shows only newer results. A team
// led by another session shows only when its oldest shown item is older than 30 minutes, at once when its leader process is gone or is
// an earlier session of this Claude process, and never while its leader is alive. A team asleep in its config names how to continue it.
// Reading a report does not mark it handled.
import { spawnSync } from 'child_process';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { resolveHostPid } from './session-owner.mjs';
import {
  LEADER_WORKER,
  TEAM_NAME,
  clearCommand,
  finishedResults,
  omcPrefix,
  openLeaderQuestions,
  readJson,
  teamLeaderSession,
  unreadLeaderReports,
} from './team-mail.mjs';

const TIME_BUDGET_MS = 200;
const TEAM_LIMIT = 50;
const SHOWN_TEAMS = 3;
const WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const OTHER_SESSION_MS = 30 * 60 * 1000;
const SHORT_MAX_CHARS = 200;
const NOTICE_FILE = 'start-notice.json';
// The whole leader reading of the teams another session leads, one child process bounded by this budget. On Windows the start identity
// is read through PowerShell, whose cold start can take longer than 300 ms; the session owner's probes get 3000 ms there as well.
const OBSERVE_BUDGET_MS = process.platform === 'win32' ? 3000 : 300;
const LEADER_STATES = new Set(['alive', 'dead', 'unknown']);
// The child reads the teams' configs from stdin and prints each team's observed leader state. A team whose read throws is unknown.
const OBSERVE_SCRIPT = "import { readFileSync } from 'node:fs'; import { pathToFileURL } from 'node:url'; const teams = JSON.parse(readFileSync(0, 'utf8')); const { observeTeamLeader } = await import(pathToFileURL(process.argv[1]).href); const states = {}; for (const { team, config } of teams) { try { states[team] = observeTeamLeader(config); } catch { states[team] = 'unknown'; } } process.stdout.write(JSON.stringify(states));";

function teamsDir(omcRoot) {
  return join(omcRoot, 'state', 'team');
}

/** The team directories to read: the first TEAM_LIMIT entries in name order, with a valid team name. */
function listTeams(omcRoot) {
  let names;
  try {
    names = readdirSync(teamsDir(omcRoot), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  return names.slice(0, TEAM_LIMIT).filter((name) => TEAM_NAME.test(name));
}

/** The time up to which the team's finished results have been shown, in milliseconds; 0 when nothing was recorded. */
function resultsThroughOf(omcRoot, team) {
  const through = Date.parse(readJson(join(teamsDir(omcRoot), team, NOTICE_FILE))?.results_through);
  return Number.isFinite(through) ? through : 0;
}

/** The age of a message in the short form of the status: minutes below an hour, hours below a day, then days. */
function formatAge(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function counted(n, singular, plural) {
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * The leader state of each team led by another session, from the leader module of the plugin build. The reads run in one child process,
 * because observeTeamLeader is synchronous and its probes can block on their own; the budget (`budgetMs`, in milliseconds) bounds them all
 * together. A team without a state (no module, a failed read, a timeout) is absent from the map, which the caller reads as unknown.
 */
function observeOtherLeaders(items, leaderModule, budgetMs) {
  const states = new Map();
  if (items.length === 0 || !leaderModule || !existsSync(leaderModule)) return states;
  try {
    // spawnSync throws on a fractional timeout, and the budget the hook passes is the time left in milliseconds, which has a fraction.
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', OBSERVE_SCRIPT, leaderModule], {
      input: JSON.stringify(items.map((item) => ({ team: item.team, config: item.leaderConfig }))),
      encoding: 'utf8',
      timeout: Math.max(1, Math.floor(budgetMs)),
      windowsHide: true,
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') return states;
    const read = JSON.parse(result.stdout);
    for (const item of items) {
      if (LEADER_STATES.has(read[item.team])) states.set(item.team, read[item.team]);
    }
  } catch {
    // A child that cannot run or answer leaves every team unknown.
  }
  return states;
}

/**
 * What one team adds to the block, or null when it shows nothing. Unreadable files give nothing for that part; the caller skips a team
 * whose reader throws. The leader state of a team led by another session is read by the caller, which applies the rules for it.
 */
function summarizeTeam(omcRoot, team, sessionId, now) {
  const since = now - WINDOW_MS;
  const inWindow = (time) => Number.isFinite(time) && time >= since;
  const reports = unreadLeaderReports(omcRoot, team).filter((item) => inWindow(Date.parse(item.createdAt)));
  const questions = openLeaderQuestions(omcRoot, team).filter((item) => inWindow(Date.parse(item.createdAt)));
  const hasMail = reports.length + questions.length > 0;
  const through = resultsThroughOf(omcRoot, team);
  const results = finishedResults(omcRoot, team)
    .map((item) => ({ at: Date.parse(item.completedAt), completedAt: item.completedAt }))
    .filter((item) => inWindow(item.at) && (hasMail || item.at > through));
  if (!hasMail && results.length === 0) return null;

  const config = readJson(join(teamsDir(omcRoot), team, 'config.json')) ?? {};
  const leader = teamLeaderSession(omcRoot, team);
  const other = leader !== '' && leader !== sessionId;
  const mailTimes = [...reports, ...questions].map((item) => Date.parse(item.createdAt));
  const shownTimes = [...mailTimes, ...results.map((item) => item.at)];

  const newest = results.reduce((best, item) => (best === null || item.at > best.at ? item : best), null);
  return {
    team,
    other,
    asleep: config.sleep?.phase === 'asleep',
    leaderConfig: { host_boot: config.host_boot, leader_process: config.leader_process },
    reports: reports.length,
    questions: questions.length,
    oldestMail: hasMail ? Math.min(...mailTimes) : null,
    oldestShown: Math.min(...shownTimes),
    results: results.length,
    newest: newest === null ? null : newest.completedAt,
    newestAt: newest === null ? 0 : newest.at,
    through,
  };
}

/** What the entry says about who leads the team; null when nothing is said (this session's team, awake). */
function leadershipNote(item, prefix) {
  if (item.other) {
    if (item.asleep) return `asleep; to continue it here: ${prefix} team takeover ${item.team}, then ${prefix} team wake ${item.team}`;
    if (item.leaderState === 'dead') return `its leader session is gone; to lead it here: ${prefix} team takeover ${item.team}`;
    if (item.earlierSession) return `led by an earlier session of this Claude; to lead it here: ${prefix} team takeover ${item.team}`;
    return 'led by another session';
  }
  return item.asleep ? `asleep; to wake it: ${prefix} team wake ${item.team}` : null;
}

function teamEntry(item, now, prefix) {
  const parts = [];
  if (item.reports > 0) parts.push(counted(item.reports, 'unread report', 'unread reports'));
  if (item.questions > 0) parts.push(counted(item.questions, 'open question', 'open questions'));
  if (item.oldestMail !== null) parts.push(`oldest ${formatAge(now - item.oldestMail)}`);
  if (item.results > 0) parts.push(`${counted(item.results, 'finished task', 'finished tasks')} with results`);
  const note = leadershipNote(item, prefix);
  if (note !== null) parts.push(note);
  return `${item.team} (${parts.join(', ')})`;
}

/** The command that reads the tasks of a team; the same shape the worker-facing commands use. */
function tasksCommand(prefix, team) {
  return `${prefix} team api list-tasks --input '${JSON.stringify({ team_name: team })}' --json`;
}

/** The command that reads the leader's mailbox without delivered messages, as leaderMailboxListCommand in src/team/mailbox-unread.ts. */
function mailboxListCommand(prefix, team) {
  const input = JSON.stringify({ team_name: team, worker: LEADER_WORKER, include_delivered: false });
  return `${prefix} team api mailbox-list --input '${input}' --json`;
}

/** The full form: one line, at most SHOWN_TEAMS teams, then the count of the rest. Only the commands of the shown teams appear. */
function fullText(shown, prefix, now) {
  const head = shown.slice(0, SHOWN_TEAMS);
  const more = shown.length - head.length;
  const teamsText = head.map((item) => teamEntry(item, now, prefix)).join('; ') + (more > 0 ? `; and ${more} more teams` : '');
  const reads = [];
  const marks = [];
  for (const item of head) {
    if (item.reports + item.questions > 0) reads.push(mailboxListCommand(prefix, item.team));
    // A question is closed by its answer, so only a report takes the mark.
    if (item.reports > 0) marks.push(clearCommand(prefix, item.team, '<message_id>'));
    if (item.results > 0) reads.push(tasksCommand(prefix, item.team));
  }
  const sentences = [`[TEAM MAIL] Team work is waiting in this project: ${teamsText}.`];
  if (reads.length > 0) sentences.push(`Before assigning this work again, read it: ${reads.join('; ')}.`);
  if (marks.length > 0) sentences.push(`If you lead the team, mark each report you have handled: ${marks.join('; ')}.`);
  return sentences.join(' ');
}

/**
 * The short form: as many team names as fit in SHORT_MAX_CHARS. It ends with the command that reads the first team when that fits; otherwise
 * it names the teams alone. Null when not even the first team fits.
 */
function shortText(shown, prefix) {
  const names = shown.map((item) => item.team);
  for (const ending of [`. Run ${prefix} team status ${names[0]}.`, '.']) {
    for (let kept = names.length; kept >= 1; kept -= 1) {
      const more = names.length - kept;
      const text = `[TEAM MAIL] Team work is waiting in: ${names.slice(0, kept).join(', ')}${more > 0 ? `, and ${more} more` : ''}${ending}`;
      if (text.length <= SHORT_MAX_CHARS) return text;
    }
  }
  return null;
}

/** Records the newest shown result of a team. The team directory must exist already: this never creates it. */
function writeResultsThrough(omcRoot, team, newest) {
  const dir = join(teamsDir(omcRoot), team);
  if (!existsSync(dir)) return;
  atomicWriteFileSync(join(dir, NOTICE_FILE), JSON.stringify({ results_through: newest }));
}

/**
 * The team-mail block of a SessionStart, or null when the switch is off or no team has work to show. The caller checks that the
 * session is a top-level one that starts, resumes or clears. `leaderModule` is the path of the plugin's dist/team/team-leader.js, or
 * null when there is no plugin build; without it every team led by another session is unknown. `teams` names the teams the full text names.
 * `commit(text)` records the results of the teams the full text names, and only when `text` is that full text; it runs only once the
 * block is in the final context. Reading does not mark any report as handled.
 * `observeBudgetMs` is the time limit in milliseconds of the whole leader reading of the teams led by another session. It defaults to
 * OBSERVE_BUDGET_MS (300, or 3000 on Windows). A reading that runs past it leaves those teams unknown.
 */
export function teamMailStartBlock({
  omcRoot,
  sessionId = '',
  now = Date.now(),
  env = process.env,
  leaderModule = null,
  observeBudgetMs = OBSERVE_BUDGET_MS,
}) {
  if (env.OMC_TEAM_MAIL_REMINDERS === '0') return null;
  try {
    const deadline = Date.now() + TIME_BUDGET_MS;
    const found = [];
    for (const team of listTeams(omcRoot)) {
      if (Date.now() >= deadline) break;
      try {
        const item = summarizeTeam(omcRoot, team, sessionId, now);
        if (item) found.push(item);
      } catch {
        // A team that cannot be read is left out; the other teams still show.
      }
    }

    const others = found.filter((item) => item.other);
    const leaders = observeOtherLeaders(others, leaderModule, observeBudgetMs);
    // A live leader process that is this Claude process belongs to an earlier session of it: a /clear whose hand-over failed left the team
    // with it. Such a team shows at once, like one with an ended leader. The host is read only when a leader is alive.
    const hostPid = others.some((item) => leaders.get(item.team) === 'alive') ? resolveHostPid(env) : null;
    const shown = [];
    for (const item of found) {
      if (item.other) {
        item.leaderState = leaders.get(item.team) ?? 'unknown';
        item.earlierSession = item.leaderState === 'alive' && item.leaderConfig.leader_process?.pid === hostPid;
        if (item.leaderState === 'alive' && !item.earlierSession) continue;
        if (item.leaderState !== 'dead' && !item.earlierSession && now - item.oldestShown <= OTHER_SESSION_MS) continue;
      }
      shown.push(item);
    }
    if (shown.length === 0) return null;

    const prefix = omcPrefix(env);
    const full = fullText(shown, prefix, now);
    // The short text names teams without their results, so only the teams the full text names can be recorded, and only for the full text.
    const named = shown.slice(0, SHOWN_TEAMS).filter((item) => item.newestAt > item.through);
    return {
      id: 'team-mail',
      full,
      short: shortText(shown, prefix),
      teams: shown.slice(0, SHOWN_TEAMS).map((item) => item.team),
      commit(text) {
        if (text !== full) return;
        for (const item of named) {
          try {
            writeResultsThrough(omcRoot, item.team, item.newest);
          } catch {
            // A failed write only repeats the results at the next start.
          }
        }
      },
    };
  } catch {
    return null;
  }
}
