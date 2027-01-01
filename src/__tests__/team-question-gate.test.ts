// Team question gate (OMC_TEAM_MAIL_REMINDERS, on unless set to 0): a worker question the leader has not answered holds the
// leader's Stop once, whatever mode or background work is active. Stop scenarios run the plugin hook (scripts/persistent-mode.mjs)
// and its standalone copy (templates/hooks/persistent-mode.mjs) as child processes, as Claude Code does.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { currentProcessStartIdentity } from "../team/team-owner-epoch.js";
import { copyHookLibDir } from "./helpers/hook-lib.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT_HOOK = join(REPO_ROOT, "scripts", "persistent-mode.mjs");
// The template runs the way a standalone install places it: its own hooks/ directory with the shared lib beside it.
const TEMPLATE_ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), "team-question-template-")));
const TEMPLATE_HOOK = join(TEMPLATE_ROOT, "hooks", "persistent-mode.mjs");
mkdirSync(join(TEMPLATE_ROOT, "hooks"), { recursive: true });
copyFileSync(join(REPO_ROOT, "templates", "hooks", "persistent-mode.mjs"), TEMPLATE_HOOK);
copyHookLibDir(join(TEMPLATE_ROOT, "hooks", "lib"));
afterAll(() => rmSync(TEMPLATE_ROOT, { recursive: true, force: true }));

const HOOKS: Array<[string, string]> = [
  ["script", SCRIPT_HOOK],
  ["template", TEMPLATE_HOOK],
];

const SESSION = "sess-team-question-gate";
const WORKER = "worker-2";
const QUESTION = "Which schema should the migration use?";
const TEAM_QUESTION = "[TEAM QUESTION]";
const TEAM_REASON = "[TEAM - Phase: team-exec] Team mode active. Continue working. When all team tasks complete, run /oh-my-claudecode:cancel to cleanly exit. If cancel fails, retry with /oh-my-claudecode:cancel --force.";

interface StopOutput {
  continue?: boolean;
  decision?: string;
  reason?: string;
}

interface Fixture {
  root: string;
  project: string;
  home: string;
}

function makeFixture(): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "team-question-gate-")));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync("git", ["init"], { cwd: project, stdio: "pipe" });
  return { root, project, home };
}

function runStop(
  hook: string,
  f: Fixture,
  extra: Record<string, unknown> = {},
  switches: Record<string, string> = {},
): StopOutput {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(OMC_|DISABLE_OMC)/.test(name)) env[name] = value;
  }
  const input = {
    hook_event_name: "Stop",
    session_id: SESSION,
    cwd: f.project,
    stop_hook_active: false,
    last_assistant_message: "Working on the migration.",
    ...extra,
  };
  const stdout = execFileSync(process.execPath, [hook], {
    cwd: f.project,
    input: JSON.stringify(input),
    encoding: "utf8",
    env: {
      ...env,
      HOME: f.home,
      USERPROFILE: f.home,
      CLAUDE_CONFIG_DIR: join(f.home, "claude-config"),
      OMC_STATE_DIR: "",
      OMC_PERSISTENT_MODE_TIMEOUT_MS: "3000",
      ...switches,
    },
    timeout: 20_000,
  });
  return JSON.parse(stdout.trim()) as StopOutput;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

const now = (): string => new Date().toISOString();
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function sessionDir(f: Fixture): string {
  return join(f.project, ".omc", "state", "sessions", SESSION);
}

function writeSession(f: Fixture, file: string, value: unknown): void {
  writeJson(join(sessionDir(f), file), value);
}

function readSession(f: Fixture, file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(sessionDir(f), file), "utf8")) as Record<string, unknown>;
}

function activeTeam(f: Fixture): void {
  writeSession(f, "team-state.json", {
    active: true,
    session_id: SESSION,
    current_phase: "team-exec",
    started_at: now(),
    last_checked_at: now(),
  });
}

function activeRalph(f: Fixture): void {
  writeSession(f, "ralph-state.json", {
    active: true,
    session_id: SESSION,
    iteration: 3,
    max_iterations: 100,
    prompt: "ship it",
    started_at: now(),
    updated_at: now(),
    last_checked_at: now(),
  });
}

function runningHudJob(f: Fixture): void {
  writeSession(f, "hud-state.json", {
    timestamp: now(),
    backgroundTasks: [{ id: "bg1", description: "npm test", status: "running", startedAt: now(), agentType: "bash" }],
  });
}

function teamDir(f: Fixture, team: string): string {
  return join(f.project, ".omc", "state", "team", team);
}

// A team whose manifest makes `leaderSession` the leader and whose only worker is WORKER.
function addTeam(f: Fixture, team: string, leaderSession = SESSION): void {
  const dir = teamDir(f, team);
  writeJson(join(dir, "manifest.json"), { name: team, leader: { session_id: leaderSession, worker_id: "leader-fixed", role: "leader" } });
  writeJson(join(dir, "config.json"), { name: team, workers: [{ name: WORKER }] });
}

function addMessage(f: Fixture, team: string, message: Record<string, unknown>): void {
  const path = join(teamDir(f, team), "mailbox", "leader-fixed.json");
  const box = existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as { worker: string; messages: unknown[] })
    : { worker: "leader-fixed", messages: [] as unknown[] };
  box.messages.push(message);
  writeJson(path, box);
}

// A question from WORKER to the leader, asked four minutes ago; `fields` overrides any of its fields.
function addQuestion(f: Fixture, team: string, messageId: string, fields: Record<string, unknown> = {}): void {
  addMessage(f, team, {
    message_id: messageId,
    from_worker: WORKER,
    to_worker: "leader-fixed",
    kind: "question",
    body: QUESTION,
    created_at: minutesAgo(4),
    ...fields,
  });
}

// The wait of an `omc team wait` run by a live process: the team's waiter is alive, so the gate skips that team. Like the runtime, the wait
// records the start identity of its process; the gate reads a wait without a valid identity as not running.
function addLiveWaiter(f: Fixture, team: string): void {
  writeJson(join(teamDir(f, team), "wait-state.json"), {
    waiter: { pid: process.pid, process_started_at: currentProcessStartIdentity(process.pid) },
  });
}

const RUNNING_TEAM_WAIT = (team: string) => [{ id: "b1", type: "shell", status: "running", command: `omc team wait ${team}` }];

describe.each(HOOKS)("team question gate: %s", (_label, hook) => {
  let f: Fixture;

  beforeEach(() => {
    f = makeFixture();
  });

  afterEach(() => {
    rmSync(f.root, { recursive: true, force: true });
  });

  it("holds the first Stop once for an open worker question, naming the worker and the answer command", () => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");

    const first = runStop(hook, f);

    expect(first.decision).toBe("block");
    const reason = String(first.reason);
    expect(reason.startsWith(TEAM_QUESTION)).toBe(true);
    expect(occurrences(reason, TEAM_QUESTION)).toBe(1);
    expect(reason).toContain(WORKER);
    expect(reason).toContain("4 min");
    expect(reason).toContain(QUESTION);
    expect(reason).toContain("send-message");
    expect(reason).toContain("Only an answer closes the question.");
  });

  it("lets the next Stop through once the question has been shown", () => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");
    runStop(hook, f);

    const second = runStop(hook, f);

    expect(second.continue).toBe(true);
    expect(second.decision).toBeUndefined();
  });

  it("holds the Stop once more for a question that arrives after the first hold", () => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");
    runStop(hook, f);
    runStop(hook, f);
    addQuestion(f, "alpha", "q2", { body: "Should the old table stay until the cutover?" });

    const third = runStop(hook, f);

    expect(third.decision).toBe("block");
    const reason = String(third.reason);
    expect(occurrences(reason, TEAM_QUESTION)).toBe(1);
    expect(reason).toContain("Should the old table stay until the cutover?");
    const fourth = runStop(hook, f);
    expect(fourth.continue).toBe(true);
    expect(fourth.decision).toBeUndefined();
  });

  it("adds the question to the team reason, and the next Stop keeps only the team reason", () => {
    activeTeam(f);
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");

    const first = runStop(hook, f);

    expect(first.decision).toBe("block");
    expect(String(first.reason)).toContain("[TEAM - Phase: team-exec]");
    expect(String(first.reason)).toContain(TEAM_QUESTION);

    const second = runStop(hook, f, { stop_hook_active: false });

    expect(second.decision).toBe("block");
    expect(second.reason).toBe(TEAM_REASON);
  });

  it("adds the question to the Ralph continuation and advances the iteration by one", () => {
    activeRalph(f);
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");

    const out = runStop(hook, f);

    expect(out.decision).toBe("block");
    expect(String(out.reason)).toContain("[RALPH LOOP - ITERATION 4/100]");
    expect(String(out.reason)).toContain(TEAM_QUESTION);
    expect(readSession(f, "ralph-state.json").iteration).toBe(4);
  });

  it("leads the reason with the question when background work would end the turn", () => {
    activeTeam(f);
    runningHudJob(f);
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");

    const out = runStop(hook, f);

    expect(out.decision).toBe("block");
    expect(String(out.reason).startsWith(TEAM_QUESTION)).toBe(true);
  });

  it("holds the Stop once when the team reinforcement ceiling releases it, with the question alone", () => {
    writeSession(f, "team-state.json", {
      active: true,
      session_id: SESSION,
      current_phase: "team-exec",
      reinforcement_count: 20,
      started_at: now(),
      last_checked_at: now(),
    });
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");

    const out = runStop(hook, f);

    expect(out.decision).toBe("block");
    expect(String(out.reason).startsWith(TEAM_QUESTION)).toBe(true);
    expect(String(out.reason)).not.toContain("[TEAM - Phase");
    const next = runStop(hook, f);
    expect(next.continue).toBe(true);
    expect(next.decision).toBeUndefined();
  });

  it("holds a question the leader has marked delivered, since marking does not close it", () => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1", { delivered_at: now() });

    const first = runStop(hook, f);
    const second = runStop(hook, f);

    expect(first.decision).toBe("block");
    expect(String(first.reason)).toContain(TEAM_QUESTION);
    expect(second.continue).toBe(true);
    expect(second.decision).toBeUndefined();
  });

  it("lets the Stop through while an omc team wait for the question's team runs and its waiter is alive", () => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");
    addLiveWaiter(f, "alpha");

    const out = runStop(hook, f, { background_tasks: RUNNING_TEAM_WAIT("alpha") });

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
  });

  it("holds the Stop once for a question in a team that no live omc team wait covers", () => {
    addTeam(f, "alpha");
    addLiveWaiter(f, "alpha");
    addTeam(f, "beta");
    addQuestion(f, "beta", "q1");
    const background = RUNNING_TEAM_WAIT("alpha");

    const first = runStop(hook, f, { background_tasks: background });
    const second = runStop(hook, f, { background_tasks: background });

    expect(first.decision).toBe("block");
    expect(occurrences(String(first.reason), TEAM_QUESTION)).toBe(1);
    expect(second.continue).toBe(true);
    expect(second.decision).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ["a report to the leader", { kind: "report", body: "Schema is done and the tests pass." }],
    ["an ACK", { kind: "ack", body: "ACK: received" }],
    ["a question that has an answer", { answered_at: minutesAgo(1) }],
  ])("lets the Stop through for %s", (_name, fields) => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1", fields);

    const out = runStop(hook, f);

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
  });

  it("lets the Stop through when another session leads the team", () => {
    addTeam(f, "alpha", "other-session");
    addQuestion(f, "alpha", "q1");

    const out = runStop(hook, f);

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
  });

  it("lets the Stop through with OMC_TEAM_MAIL_REMINDERS=0, and keeps the team reason unchanged", () => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");
    const release = runStop(hook, f, {}, { OMC_TEAM_MAIL_REMINDERS: "0" });

    expect(release.continue).toBe(true);
    expect(release.decision).toBeUndefined();

    activeTeam(f);
    const team = runStop(hook, f, {}, { OMC_TEAM_MAIL_REMINDERS: "0" });

    expect(team.decision).toBe("block");
    expect(team.reason).toBe(TEAM_REASON);
  });

  it("lets the Stop through when stop_hook_active is set", () => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");

    const out = runStop(hook, f, { stop_hook_active: true });

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
  });

  it("lets the Stop through when the leader's last message asks the human something", () => {
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");

    const out = runStop(hook, f, { last_assistant_message: "Which option do you want?" });

    expect(out.continue).toBe(true);
    expect(out.decision).toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "lets the Stop through when the session directory is read-only",
    () => {
      addTeam(f, "alpha");
      addQuestion(f, "alpha", "q1");
      mkdirSync(sessionDir(f), { recursive: true });
      chmodSync(sessionDir(f), 0o555);
      try {
        const out = runStop(hook, f);

        expect(out.continue).toBe(true);
        expect(out.decision).toBeUndefined();
      } finally {
        chmodSync(sessionDir(f), 0o755);
      }
    },
  );
});

describe("script: ultragoal at its reinforcement ceiling", () => {
  let f: Fixture;

  beforeEach(() => {
    f = makeFixture();
  });

  afterEach(() => {
    rmSync(f.root, { recursive: true, force: true });
  });

  it("holds the Stop once with the question and no mode command, then lets the next Stop through", () => {
    writeSession(f, "ultragoal-state.json", {
      active: true,
      session_id: SESSION,
      current_phase: "executing",
      reinforcement_count: 50,
      max_reinforcements: 50,
      started_at: now(),
      updated_at: now(),
      last_checked_at: now(),
    });
    addTeam(f, "alpha");
    addQuestion(f, "alpha", "q1");

    const out = runStop(SCRIPT_HOOK, f);

    expect(out.decision).toBe("block");
    expect(String(out.reason).startsWith(TEAM_QUESTION)).toBe(true);
    expect(String(out.reason)).not.toContain("[ULTRAGOAL");
    const next = runStop(SCRIPT_HOOK, f);
    expect(next.continue).toBe(true);
    expect(next.decision).toBeUndefined();
  });
});
