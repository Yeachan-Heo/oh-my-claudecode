import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseAgentOutput } from "../benchmarks/shared/parser.ts";
import { buildReport, loadRuns, renderReport, type ScoredRun } from "../benchmarks/panel/report.ts";
import {
  PANEL_FIXTURES,
  panelCost,
  parseSoloOutput,
  planCalls,
  runCli,
  scoreAnswer,
} from "../benchmarks/panel/run-panel.ts";

// Fake provider CLIs. They answer on the PATH of the test, never reach a model and log every call.
const FAKE_CLAUDE = `#!/bin/sh
echo "claude $*" >> "$FAKE_LOG/calls.log"
cat > "$FAKE_LOG/claude-prompt-$$.txt"
if [ -n "$FAKE_CLAUDE_ERROR" ]; then
  printf '%s\\n' '{"type":"result","subtype":"error_max_budget_usd","is_error":true,"result":"","total_cost_usd":0.25}'
  exit 1
fi
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"## Critical\\n- Unused variable at code-utils-clean.ts:3 is never read.","total_cost_usd":0.25}'
`;

const FAKE_OMC = `#!/bin/sh
echo "omc $* OMC_COUNCIL=$OMC_COUNCIL" >> "$FAKE_LOG/calls.log"
case "$1 $2" in
  "council run")
    run=$(mktemp -d "$FAKE_LOG/council-XXXXXX")
    printf '%s\\n' '{"provider":"claude","phase":"advice","cost_usd":0.1}' '{"provider":"codex","phase":"advice"}' > "$run/usage.jsonl"
    if [ -z "$FAKE_OMC_NO_CHAIR" ]; then printf '%s\\n' 'Chair: the variable at code-utils-clean.ts:3 is unused.' > "$run/chair.txt"; fi
    echo "$run"
    ;;
  "council wait") ;;
  *) echo "fake omc: unknown $*" >&2; exit 1 ;;
esac
`;

const CLEAN = PANEL_FIXTURES.find((fixture) => fixture.id === "code-utils-clean")!;

describe("panel benchmark: call plan", () => {
  it("plans one solo call and seven panel calls per fixture run, and 96 in total for the default brief set", () => {
    const plan = planCalls(4, 3);
    expect(plan.panelCallsPerRun).toBe(7);
    expect(plan.solo).toBe(12);
    expect(plan.panel).toBe(84);
    expect(plan.total).toBe(96);
  });

  it("prints the call count and calls no provider without --yes", async () => {
    const log = mkdtempSync(join(tmpdir(), "panel-plan-"));
    vi.stubEnv("FAKE_LOG", log);
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = await runCli(["--fixture", CLEAN.id, "--runs", "1", "--out", join(log, "out")]);
      expect(code).toBe(0);
      expect(print.mock.calls.map((args) => String(args[0])).join("\n")).toContain("Planned provider calls: 8");
      expect(existsSync(join(log, "out"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(log, { recursive: true, force: true });
    }
  });
});

describe("panel benchmark: cost and solo output", () => {
  it("reports no data when the Codex cost is missing", () => {
    const cost = panelCost([
      { provider: "claude", cost_usd: 0.1 },
      { provider: "codex", phase: "advice" },
    ]);
    expect(cost.usd).toBeNull();
    expect(cost).toMatchObject({ reason: "no data: cost missing for codex" });
  });

  it("sums the cost when every usage line carries one", () => {
    expect(panelCost([{ provider: "claude", cost_usd: 0.1 }, { provider: "codex", cost_usd: 0.2 }])).toEqual({ usd: expect.closeTo(0.3, 10) });
  });

  it("sums a council round whose seats are all claude, failed calls included", () => {
    expect(panelCost([
      { provider: "claude", phase: "advice", cost_usd: 0.25 },
      { provider: "claude", phase: "advice", cost_usd: 0.25 },
      { provider: "claude", phase: "chair", cost_usd: 0.5 },
    ])).toEqual({ usd: expect.closeTo(1, 10) });
  });

  it("reads the answer and cost of claude's JSON result", () => {
    const parsed = parseSoloOutput('{"type":"result","is_error":false,"result":"answer","total_cost_usd":0.5}');
    expect(parsed).toEqual({ ok: true, text: "answer", cost: { usd: 0.5 } });
  });

  it("keeps the cost of a failed claude call", () => {
    expect(parseSoloOutput('{"type":"result","is_error":true,"subtype":"error_max_budget_usd","total_cost_usd":0.25}')).toEqual({
      ok: false,
      error: "claude reported an error: error_max_budget_usd",
      cost: { usd: 0.25 },
    });
  });

  it("fails a claude error result and leaves the cost as no data without total_cost_usd", () => {
    expect(parseSoloOutput('{"type":"result","is_error":true,"subtype":"error_max_budget_usd"}')).toMatchObject({ ok: false });
    expect(parseSoloOutput('{"type":"result","is_error":false,"result":"answer"}')).toEqual({
      ok: true,
      text: "answer",
      cost: { usd: null, reason: "no data: claude output has no total_cost_usd" },
    });
  });
});

describe("panel benchmark: scoring", () => {
  it("counts the findings of a clean fixture as false alarms", () => {
    const answer = "## Critical\n- Unused variable at code-utils-clean.ts:3 is never read.\n\n## Minor\n- Missing doc comment on the exported helper.\n";
    // The clean fixture is scored with the generic parser here, so the expected count comes from the same parser.
    const parsed = parseAgentOutput(answer, "code-reviewer");
    const found = parsed.criticalFindings.length + parsed.majorFindings.length + parsed.minorFindings.length;
    expect(found).toBeGreaterThan(0);

    const score = scoreAnswer(answer, { ...CLEAN, agentType: "code-reviewer" });
    expect(score.hits).toBe(0);
    expect(score.misses).toBe(0);
    expect(score.falseAlarms).toBe(found);
  });

  it("renders a failed-run count and the cost reason in the markdown report", () => {
    const runs: ScoredRun[] = [
      {
        meta: { mode: "panel", fixtureId: CLEAN.id, run: 1, ok: false, error: "no chair.txt in the council run directory", ms: 10, cost: { usd: null, reason: "no data: cost missing for codex" } },
        score: null,
      },
    ];
    const markdown = renderReport(buildReport(runs));
    expect(markdown).toContain("no chair.txt in the council run directory");
    expect(markdown).toContain("no data: cost missing for codex");
  });
});

describe.skipIf(process.platform === "win32")("panel benchmark: end to end with fake providers", () => {
  let root: string;
  let bin: string;
  let log: string;

  const writeExecutable = (path: string, body: string) => {
    writeFileSync(path, body);
    chmodSync(path, 0o755);
  };

  const calls = () => (existsSync(join(log, "calls.log")) ? readFileSync(join(log, "calls.log"), "utf8") : "");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "panel-e2e-"));
    bin = join(root, "bin");
    log = join(root, "log");
    mkdirSync(bin);
    mkdirSync(log);
    writeExecutable(join(bin, "claude"), FAKE_CLAUDE);
    writeExecutable(join(bin, "omc"), FAKE_OMC);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    vi.stubEnv("FAKE_LOG", log);
    vi.stubEnv("FAKE_OMC_NO_CHAIR", "");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("recompute gives the same report and calls no provider", async () => {
    const out = join(root, "out");
    expect(await runCli(["--yes", "--fixture", CLEAN.id, "--runs", "2", "--out", out])).toBe(0);
    const first = readFileSync(join(out, "report.json"), "utf8");
    const callsBefore = calls();

    expect(await runCli(["--report", out])).toBe(0);
    expect(readFileSync(join(out, "report.json"), "utf8")).toBe(first);
    expect(calls()).toBe(callsBefore);

    const report = JSON.parse(first) as ReturnType<typeof buildReport>;
    expect(report.modes.solo.completed).toBe(2);
    expect(report.modes.panel.completed).toBe(2);
    // Every solo answer is a clean-fixture answer, so each of its findings is a false alarm, in both runs.
    const solo = readFileSync(join(out, "solo", CLEAN.id, "run-1", "answer.txt"), "utf8");
    const parsed = parseAgentOutput(solo, CLEAN.agentType);
    const found = parsed.criticalFindings.length + parsed.majorFindings.length + parsed.minorFindings.length;
    expect(report.modes.solo.falseAlarms).toBe(2 * found);
  });

  it("passes the panel flags and OMC_COUNCIL=1, and the solo prompt carries the same task text", async () => {
    const out = join(root, "out");
    expect(await runCli(["--yes", "--fixture", CLEAN.id, "--runs", "1", "--out", out])).toBe(0);
    expect(calls()).toContain("--goal review --depth standard --members 3");
    expect(calls()).toContain("--context-file");
    expect(calls()).toContain("OMC_COUNCIL=1");
    expect(calls()).toContain("--max-budget-usd 1");
    const promptFile = readdirSync(log).find((name) => name.startsWith("claude-prompt-"));
    expect(promptFile).toBeDefined();
    const prompt = readFileSync(join(log, promptFile!), "utf8");
    expect(prompt).toContain("Review the code for defects, security problems and missing cases.");
  });

  it("a missing chair.txt is a failed panel run, and the panel cost reads no data", async () => {
    vi.stubEnv("FAKE_OMC_NO_CHAIR", "1");
    const out = join(root, "out");
    expect(await runCli(["--yes", "--fixture", CLEAN.id, "--runs", "1", "--out", out])).toBe(0);

    const panel = JSON.parse(readFileSync(join(out, "panel", CLEAN.id, "run-1", "meta.json"), "utf8"));
    expect(panel.ok).toBe(false);
    expect(panel.error).toContain("chair.txt");
    expect(panel.cost.usd).toBeNull();

    const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as ReturnType<typeof buildReport>;
    expect(report.modes.panel.failed).toBe(1);
    expect(report.modes.solo.completed).toBe(1);
    expect(loadRuns(out)).toHaveLength(2);
  });

  it("keeps the cost of a solo run whose claude call exited with an error", async () => {
    vi.stubEnv("FAKE_CLAUDE_ERROR", "1");
    const out = join(root, "out");
    expect(await runCli(["--yes", "--fixture", CLEAN.id, "--runs", "1", "--out", out])).toBe(0);

    const solo = JSON.parse(readFileSync(join(out, "solo", CLEAN.id, "run-1", "meta.json"), "utf8"));
    expect(solo.ok).toBe(false);
    expect(solo.error).toContain("claude exited 1");
    expect(solo.cost).toEqual({ usd: 0.25 });
  });

  it("the call limit stops before the first call", async () => {
    const out = join(root, "out");
    // One fixture run plans 8 calls; a limit of 7 refuses the run before any provider starts.
    expect(await runCli(["--yes", "--fixture", CLEAN.id, "--runs", "1", "--max-calls", "7", "--out", out])).toBe(2);
    expect(calls()).toBe("");
    expect(existsSync(out)).toBe(false);
  });
});
