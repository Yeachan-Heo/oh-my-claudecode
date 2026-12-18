import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Python 3 is required: the reproduction skills ship Python scripts.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ALIGN_SCRIPTS = join(REPO_ROOT, "skills", "agent-reproduce-align", "scripts");
const FEATURE_SCRIPTS = join(REPO_ROOT, "skills", "agent-reproduce-feature", "scripts");
const HTTP_REF = join(REPO_ROOT, "tests", "fixtures", "agent-reproduce", "http-ref.jsonl");
const NORMALIZE = join(ALIGN_SCRIPTS, "normalize_trace.py");
const COMPARE = join(ALIGN_SCRIPTS, "compare_traces.py");
const CAPTURE_STATE = join(FEATURE_SCRIPTS, "capture_state.py");

// Stand-in for mitmdump: it only listens on the port that run_with_mitm.sh
// waits for, so the wrapper can start the wrapped command.
const FAKE_MITMDUMP = `#!/usr/bin/env python3
import socket
import sys
import time

port = int(sys.argv[sys.argv.index("--listen-port") + 1])
server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
server.bind(("127.0.0.1", port))
server.listen()
while True:
    time.sleep(60)
`;

let work: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "agent-reproduce-"));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

function run(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv } = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    encoding: "utf-8",
    env: { ...process.env, ...options.env },
    timeout: 60_000,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address) {
        const port = address.port;
        server.close(() => resolve(port));
      } else {
        server.close();
        reject(new Error("no port"));
      }
    });
  });
}

describe("normalize_trace.py", () => {
  it("keeps the two requests with sorted tools and without headers or timestamps", () => {
    const result = run("python3", [NORMALIZE, HTTP_REF]);
    expect(result.status, result.stderr).toBe(0);

    const trace = JSON.parse(result.stdout);
    expect(trace.request_count).toBe(2);
    const first = trace.requests[0];
    expect(first.method).toBe("POST");
    expect(first.url_path).toBe("/v1/messages?beta=tools");
    expect(first.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "read_file",
      "write_file",
    ]);
    expect(first.tools[0].required).toEqual(["path"]);

    expect(result.stdout).not.toContain("fixture-token");
    expect(result.stdout).not.toContain("authorization");
    expect(result.stdout).not.toContain("x-request-id");
    expect(result.stdout).not.toContain("1700000000");
  });
});

describe("compare_traces.py", () => {
  let refPath: string;

  beforeAll(() => {
    const normalized = run("python3", [NORMALIZE, HTTP_REF]);
    expect(normalized.status, normalized.stderr).toBe(0);
    refPath = join(work, "ref.json");
    writeFileSync(refPath, normalized.stdout, "utf-8");
  });

  it("reports no differences for identical traces and exits 0", () => {
    const result = run("python3", [COMPARE, refPath, refPath]);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toContain("No normalized trace differences found.");
  });

  it("reports the read_file row when the candidate has an empty required list", () => {
    const trace = JSON.parse(readFileSync(refPath, "utf-8"));
    for (const request of trace.requests) {
      for (const tool of request.tools) {
        if (tool.name === "read_file") tool.required = [];
      }
    }
    const candPath = join(work, "cand.json");
    writeFileSync(candPath, JSON.stringify(trace), "utf-8");

    const result = run("python3", [COMPARE, refPath, candPath]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Normalized trace differences:");
    expect(result.stdout).toContain("read_file");
  });
});

describe("run_with_mitm.sh", () => {
  it("exports proxy and CA variables to the wrapped command", async () => {
    const port = await freePort();
    const binDir = join(work, "mitm-bin");
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "mitmdump");
    writeFileSync(fake, FAKE_MITMDUMP, "utf-8");
    chmodSync(fake, 0o755);
    const home = join(work, "mitm-home");
    mkdirSync(home, { recursive: true });
    const outDir = join(work, "mitm-run");

    const result = run("bash", [join(FEATURE_SCRIPTS, "run_with_mitm.sh"), outDir, "--", "env"], {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: home,
        REPRO_PROXY_PORT: String(port),
        REPRO_MITM_DRAIN_SECONDS: "0",
      },
    });
    expect(result.status, result.stderr).toBe(0);

    const stdout = readFileSync(join(outDir, "command.stdout"), "utf-8");
    expect(stdout).toContain(`HTTPS_PROXY=http://127.0.0.1:${port}`);
    expect(stdout).toContain("NODE_EXTRA_CA_CERTS=");
    expect(stdout).toContain("SSL_CERT_FILE=");
    expect(stdout).toContain("REQUESTS_CA_BUNDLE=");
  }, 90_000);
});

describe("capture_state.py", () => {
  it("snapshots CLAUDE_CONFIG_DIR without content of sensitive files and lists the changed files in the diff", () => {
    const claudeDir = join(work, "fake-claude");
    mkdirSync(join(claudeDir, "credentials"), { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"theme":"dark"}\n', "utf-8");
    writeFileSync(
      join(claudeDir, "credentials", "token.txt"),
      "sk-ant-api03-SECRETONE0123456789\n",
      "utf-8",
    );
    const env = { CLAUDE_CONFIG_DIR: claudeDir, HOME: join(work, "state-home") };
    const before = join(work, "state-before");
    const after = join(work, "state-after");
    const diffDir = join(work, "state-diff");

    const snapBefore = run("python3", [CAPTURE_STATE, "snapshot", before, "--agent", "claude-code"], {
      env,
    });
    expect(snapBefore.status, snapBefore.stderr).toBe(0);

    writeFileSync(join(claudeDir, "credentials", "token.txt"), "sk-ant-api03-SECRETTWO0123456789\n", "utf-8");
    writeFileSync(join(claudeDir, "settings.json"), '{"theme":"light"}\n', "utf-8");

    const snapAfter = run("python3", [CAPTURE_STATE, "snapshot", after, "--agent", "claude-code"], {
      env,
    });
    expect(snapAfter.status, snapAfter.stderr).toBe(0);

    const diff = run("python3", [CAPTURE_STATE, "diff", before, after, "--out-dir", diffDir], { env });
    expect(diff.status, diff.stderr).toBe(0);

    const manifestBefore = readFileSync(join(before, "state-manifest.json"), "utf-8");
    const manifestAfter = readFileSync(join(after, "state-manifest.json"), "utf-8");
    const diffMarkdown = readFileSync(join(diffDir, "state-diff.md"), "utf-8");
    expect(JSON.parse(manifestBefore).root).toBe(realpathSync(claudeDir));
    for (const text of [manifestBefore, manifestAfter, diffMarkdown]) {
      expect(text).not.toContain("SECRETONE");
      expect(text).not.toContain("SECRETTWO");
    }
    expect(diffMarkdown).toContain("credentials/token.txt");
    expect(diffMarkdown).toContain("settings.json");
  });
});

describe("provider session guard", () => {
  it("run_tmux_capture.sh refuses to run when OMC_PROVIDER is set", () => {
    const result = run(
      "bash",
      [join(FEATURE_SCRIPTS, "run_tmux_capture.sh"), join(work, "guard-tmux"), "echo", "hi"],
      { env: { OMC_PROVIDER: "x" } },
    );
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("OMC_PROVIDER");
  });

  it("run_pair_capture.sh refuses to run when OMC_PROVIDER is set", () => {
    const result = run(
      "bash",
      [
        join(ALIGN_SCRIPTS, "run_pair_capture.sh"),
        join(work, "guard-pair"),
        "echo reference",
        "echo target",
      ],
      { env: { OMC_PROVIDER: "x" } },
    );
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("OMC_PROVIDER");
  });
});
