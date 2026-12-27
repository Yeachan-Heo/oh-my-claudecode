import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
const TMUX_CAPTURE = join(FEATURE_SCRIPTS, "run_tmux_capture.sh");
const FEATURE_SKILL = join(REPO_ROOT, "skills", "agent-reproduce-feature");
const ALIGN_SKILL = join(REPO_ROOT, "skills", "agent-reproduce-align");

// Stand-in for the mitmproxy package: llm_dump.py imports `http` from it at load time.
function mitmproxyStub(): string {
  const dir = join(work, "mitmproxy-stub");
  mkdirSync(join(dir, "mitmproxy"), { recursive: true });
  writeFileSync(join(dir, "mitmproxy", "__init__.py"), "", "utf-8");
  writeFileSync(join(dir, "mitmproxy", "http.py"), "", "utf-8");
  return dir;
}

// Prints what survives llm_dump redaction for a request body that mixes model settings,
// tool schema properties, credentials and prose.
const REDACT_PROBE = `import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import llm_dump

body = {
    "max_tokens": 1024,
    "max_completion_tokens": 64,
    "authorization": "Bearer abcdefghijklmnopqrstuvwxyz0123",
    "access_token": "plain-access-token-value",
    "prose": "token limit and basic formatting",
    "tools": [
        {
            "name": "write_stdin",
            "input_schema": {
                "type": "object",
                "properties": {"session_id": {"type": "string"}},
            },
        }
    ],
}
decoded = llm_dump._decode(json.dumps(body).encode("utf-8"))["json"]
print(json.dumps({
    "max_tokens": decoded["max_tokens"],
    "max_completion_tokens": decoded["max_completion_tokens"],
    "authorization": decoded["authorization"],
    "access_token": decoded["access_token"],
    "prose": decoded["prose"],
    "session_id": decoded["tools"][0]["input_schema"]["properties"]["session_id"],
}))
`;

// Writes one capture record per output file, with the given max_tokens, through llm_dump's body decoder.
const CAPTURE_PROBE = `import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import llm_dump

for path, max_tokens in ((sys.argv[2], 1024), (sys.argv[3], 64000)):
    body = {"model": "claude-test", "stream": True, "max_tokens": max_tokens, "messages": [{"role": "user", "content": "hi"}]}
    record = {
        "request": {"method": "POST", "url": "https://x/v1/messages", "headers": {}, "body": llm_dump._decode(json.dumps(body).encode("utf-8"))},
        "response": None,
    }
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(record) + chr(10))
`;

// Stand-in for tmux: logs every call and prints a pane for capture-pane.
const FAKE_TMUX = `#!/usr/bin/env bash
echo "$*" >> "$TMUX_LOG"
for arg in "$@"; do if [ -f "$arg" ]; then cat "$arg" >> "$TMUX_LOG.env"; fi; done
if [ "$1" = "capture-pane" ]; then echo pane; fi
`;

// Runs one skill-doc resolver line with CLAUDE_SKILL_DIR and the plugin root set as given, and returns H.
function resolveScripts(resolver: string, env: Record<string, string>): string {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.CLAUDE_SKILL_DIR;
  delete base.CLAUDE_PLUGIN_ROOT;
  delete base.OMC_PLUGIN_ROOT;
  const result = spawnSync("bash", ["-c", `${resolver}\nprintf '%s' "$H"`], {
    encoding: "utf-8",
    env: { ...base, ...env },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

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

// OpenAI Responses API traces: tool calls and tool results are input items without a `content` key.
function responsesTrace(callId: string, output: string): string {
  const input = [
    { role: "user", content: "list the files" },
    { type: "function_call", call_id: callId, name: "list_files", arguments: '{"dir":"."}' },
    { type: "function_call_output", call_id: callId, output },
  ];
  return JSON.stringify({
    request: {
      method: "POST",
      url: "https://x/v1/responses",
      body: { json: { model: "gpt-test", stream: true, input } },
    },
    response: { status_code: 200 },
  });
}

describe("normalize_trace.py tool-call messages", () => {
  function chatTrace(file: string, toolName: string, id: string): string {
    const path = join(work, file);
    const body = {
      model: "m",
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id, type: "function", function: { name: toolName, arguments: '{"path":"a"}' } }],
        },
      ],
    };
    writeFileSync(path, JSON.stringify({ request: { method: "POST", url: "https://x/v1/chat/completions", headers: {}, body: { json: body } }, response: { status_code: 200 } }) + "\n", "utf-8");
    return path;
  }

  function anthropicTrace(file: string, id: string, input: Record<string, unknown> = { path: "a" }): string {
    const path = join(work, file);
    const body = {
      model: "m",
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id, name: "read_file", input }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
      ],
    };
    writeFileSync(path, JSON.stringify({ request: { method: "POST", url: "https://x/v1/messages", headers: {}, body: { json: body } }, response: { status_code: 200 } }) + "\n", "utf-8");
    return path;
  }

  function messageHashes(path: string): string[] {
    const result = run("python3", [NORMALIZE, path]);
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout).requests[0].messages.map((message: { content_hash: string }) => message.content_hash);
  }

  it("hashes the tool name of a Chat Completions tool call, so a different tool is a content_hash difference", () => {
    const reads = messageHashes(chatTrace("chat-read.jsonl", "read_file", "call_1"));
    const writes = messageHashes(chatTrace("chat-write.jsonl", "write_file", "call_1"));
    expect(reads[0]).not.toEqual(writes[0]);
  });

  it("ignores the tool_use id inside content blocks, which changes on every run", () => {
    const first = messageHashes(anthropicTrace("anth-1.jsonl", "toolu_AAAA"));
    const second = messageHashes(anthropicTrace("anth-2.jsonl", "toolu_BBBB"));
    expect(second).toEqual(first);
  });

  it("ignores the tool_call id of a Chat Completions tool call, which changes on every run", () => {
    const first = messageHashes(chatTrace("chat-id-1.jsonl", "read_file", "call_AAA"));
    const second = messageHashes(chatTrace("chat-id-2.jsonl", "read_file", "call_BBB"));
    expect(second).toEqual(first);
  });

  it("keeps an id that is a tool argument, so a call that lacks it is a content_hash difference", () => {
    const withId = messageHashes(anthropicTrace("anth-arg-1.jsonl", "toolu_AAAA", { id: "42", repo: "x" }));
    const withoutId = messageHashes(anthropicTrace("anth-arg-2.jsonl", "toolu_AAAA", { repo: "x" }));
    expect(withoutId[0]).not.toEqual(withId[0]);
  });
});

describe("normalize_trace.py Responses API items", () => {
  it("hashes the tool result output, so a different result is a content_hash difference", () => {
    const refJsonl = join(work, "responses-ref.jsonl");
    const candJsonl = join(work, "responses-cand.jsonl");
    writeFileSync(refJsonl, responsesTrace("call_1", "exit 0\nok") + "\n", "utf-8");
    writeFileSync(candJsonl, responsesTrace("call_1", '{"status":"ok"}') + "\n", "utf-8");
    const refOut = join(work, "responses-ref.json");
    const candOut = join(work, "responses-cand.json");
    const ref = run("python3", [NORMALIZE, refJsonl]);
    const cand = run("python3", [NORMALIZE, candJsonl]);
    expect(ref.status, ref.stderr).toBe(0);
    expect(cand.status, cand.stderr).toBe(0);
    writeFileSync(refOut, ref.stdout, "utf-8");
    writeFileSync(candOut, cand.stdout, "utf-8");

    const refMessages = JSON.parse(ref.stdout).requests[0].messages;
    const candMessages = JSON.parse(cand.stdout).requests[0].messages;
    expect(refMessages[2].content_hash).not.toBe(candMessages[2].content_hash);
    expect(refMessages[1].type).toBe("function_call");
    expect(refMessages[2].type).toBe("function_call_output");

    const result = run("python3", [COMPARE, refOut, candOut]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("messages[2].content_hash");
  });

  it("ignores the call_id, which changes on every run", () => {
    const refJsonl = join(work, "responses-id-ref.jsonl");
    const candJsonl = join(work, "responses-id-cand.jsonl");
    writeFileSync(refJsonl, responsesTrace("call_1", "ok") + "\n", "utf-8");
    writeFileSync(candJsonl, responsesTrace("call_9", "ok") + "\n", "utf-8");
    const ref = run("python3", [NORMALIZE, refJsonl]);
    const cand = run("python3", [NORMALIZE, candJsonl]);
    expect(ref.status, ref.stderr).toBe(0);
    expect(cand.status, cand.stderr).toBe(0);
    const refOut = join(work, "responses-id-ref.json");
    const candOut = join(work, "responses-id-cand.json");
    writeFileSync(refOut, ref.stdout, "utf-8");
    writeFileSync(candOut, cand.stdout, "utf-8");

    const result = run("python3", [COMPARE, refOut, candOut]);
    expect(result.status, result.stdout).toBe(0);
  });
});

// Writes one capture line and returns its path. A body is either parsed JSON (`{ json }`) or raw text (`{ text }`).
function requestTrace(file: string, body: { json: unknown } | { text: string }, url = "https://x/v1/messages"): string {
  const path = join(work, file);
  const request = { method: "POST", url, headers: {}, body };
  writeFileSync(path, JSON.stringify({ request, response: { status_code: 200 } }) + "\n", "utf-8");
  return path;
}

// Normalizes one capture and writes the result beside it, so compare_traces.py can read both sides.
function normalizedFile(jsonl: string): string {
  const result = run("python3", [NORMALIZE, jsonl]);
  expect(result.status, result.stderr).toBe(0);
  const out = jsonl.replace(/\.jsonl$/, ".json");
  writeFileSync(out, result.stdout, "utf-8");
  return out;
}

describe("normalize_trace.py bodies cut short at the capture limit", () => {
  it("gives two different cut-off bodies different normalized requests, even at the same length", () => {
    // "alpha" and "bravo" have the same length, so only the hash of the cut text can tell them apart.
    const ref = normalizedFile(requestTrace("cut-ref.jsonl", { text: '{"model":"m","messages":[{"role":"user","content":"alpha' }));
    const cand = normalizedFile(requestTrace("cut-cand.jsonl", { text: '{"model":"m","messages":[{"role":"user","content":"bravo' }));
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status, result.stdout).toBe(1);
    expect(result.stdout).toContain("body_text");
  });

  it("reports no difference for two identical cut-off bodies", () => {
    const text = '{"model":"m","messages":[{"role":"user","content":"alpha';
    const ref = normalizedFile(requestTrace("cut-same-ref.jsonl", { text }));
    const cand = normalizedFile(requestTrace("cut-same-cand.jsonl", { text }));
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status, result.stdout).toBe(0);
  });
});

describe("normalize_trace.py tool schema definitions", () => {
  function defsTrace(file: string, keyword: "$defs" | "definitions", definition: unknown): string {
    const parameters = {
      type: "object",
      properties: { amount: { $ref: `#/${keyword}/Token` } },
      required: ["amount"],
      [keyword]: { Token: definition },
    };
    return requestTrace(
      file,
      { json: { model: "m", tools: [{ type: "function", function: { name: "set_limit", description: "Sets a limit.", parameters } }], messages: [{ role: "user", content: "go" }] } },
      "https://x/v1/chat/completions",
    );
  }

  it.each(["$defs", "definitions"] as const)("keeps the %s map, so a changed referenced type is a schema difference", (keyword) => {
    const tag = keyword.replace("$", "");
    const ref = normalizedFile(defsTrace(`${tag}-ref.jsonl`, keyword, { type: "string" }));
    const cand = normalizedFile(defsTrace(`${tag}-cand.jsonl`, keyword, { type: "integer" }));
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status, result.stdout).toBe(1);
    expect(result.stdout).toContain("tool[set_limit].schema");
  });

  it.each(["$defs", "definitions"] as const)("reports no difference for identical %s maps", (keyword) => {
    const tag = keyword.replace("$", "");
    const ref = normalizedFile(defsTrace(`${tag}-same-ref.jsonl`, keyword, { type: "string" }));
    const cand = normalizedFile(defsTrace(`${tag}-same-cand.jsonl`, keyword, { type: "string" }));
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status, result.stdout).toBe(0);
  });
});

describe("normalize_trace.py Responses API string input", () => {
  function promptTrace(file: string, input: string): string {
    return requestTrace(file, { json: { model: "gpt-test", stream: true, input } }, "https://x/v1/responses");
  }

  it("turns a string input into one user message", () => {
    const result = run("python3", [NORMALIZE, promptTrace("prompt-one.jsonl", "hi")]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).requests[0].messages).toEqual([
      { role: "user", type: null, content_hash: expect.any(String), content_len: 2 },
    ]);
  });

  it("hashes the prompt, so a different string input is a content_hash difference", () => {
    const ref = normalizedFile(promptTrace("prompt-ref.jsonl", "summarize the repo"));
    const cand = normalizedFile(promptTrace("prompt-cand.jsonl", "delete the repo"));
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status, result.stdout).toBe(1);
    expect(result.stdout).toContain("messages[0].content_hash");
  });

  it("reports no difference for the same string input", () => {
    const ref = normalizedFile(promptTrace("prompt-same-ref.jsonl", "summarize the repo"));
    const cand = normalizedFile(promptTrace("prompt-same-cand.jsonl", "summarize the repo"));
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status, result.stdout).toBe(0);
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

  // Records the mitmdump arguments, then listens like FAKE_MITMDUMP.
  const FAKE_MITMDUMP_RECORDING = `#!/usr/bin/env python3\nimport os\nimport sys\n\nwith open(os.environ["MITM_ARGS_FILE"], "w") as handle:\n    handle.write(" ".join(sys.argv[1:]))\n` + FAKE_MITMDUMP.split("\n").slice(1).join("\n");

  function mitmSetup(name: string) {
    const binDir = join(work, `${name}-bin`);
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "mitmdump");
    writeFileSync(fake, FAKE_MITMDUMP_RECORDING, "utf-8");
    chmodSync(fake, 0o755);
    const home = join(work, `${name}-home`);
    mkdirSync(home, { recursive: true });
    return { binDir, home, args: join(work, `${name}.args`) };
  }

  it("keeps upstream TLS verification on unless REPRO_MITM_INSECURE=1 is set", async () => {
    const port = await freePort();
    const { binDir, home, args } = mitmSetup("mitm-verify");
    const result = run("bash", [join(FEATURE_SCRIPTS, "run_with_mitm.sh"), join(work, "mitm-verify-run"), "--", "env"], {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: home,
        MITM_ARGS_FILE: args,
        REPRO_PROXY_PORT: String(port),
        REPRO_MITM_DRAIN_SECONDS: "0",
        REPRO_MITM_INSECURE: "",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(args, "utf-8")).not.toContain("ssl_insecure");
  }, 90_000);

  it("disables upstream TLS verification only when REPRO_MITM_INSECURE=1 is set", async () => {
    const port = await freePort();
    const { binDir, home, args } = mitmSetup("mitm-insecure");
    const result = run("bash", [join(FEATURE_SCRIPTS, "run_with_mitm.sh"), join(work, "mitm-insecure-run"), "--", "env"], {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: home,
        MITM_ARGS_FILE: args,
        REPRO_PROXY_PORT: String(port),
        REPRO_MITM_DRAIN_SECONDS: "0",
        REPRO_MITM_INSECURE: "1",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(args, "utf-8")).toContain("--set ssl_insecure=true");
  }, 90_000);

  it("refuses to start when another process already listens on the port, so the capture never goes to it", async () => {
    const port = await freePort();
    const squatter = createServer();
    await new Promise<void>((resolve) => squatter.listen(port, "127.0.0.1", () => resolve()));
    try {
      const { binDir, home, args } = mitmSetup("mitm-squatter");
      const outDir = join(work, "mitm-squatter-run");
      const result = run("bash", [join(FEATURE_SCRIPTS, "run_with_mitm.sh"), outDir, "--", "env"], {
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          HOME: home,
          MITM_ARGS_FILE: args,
          REPRO_PROXY_PORT: String(port),
          REPRO_MITM_DRAIN_SECONDS: "0",
        },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("already in use");
      expect(existsSync(join(outDir, "command.exit"))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }
  }, 90_000);
});

// Prints what survives the key rules for non-JSON bodies (llm_dump), and the key and flag rules in free
// text and file names (capture_state). Written without backslashes so the Python source stays literal.
const KEY_RULES_PROBE = `import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import capture_state
import llm_dump

form = llm_dump._decode(b"grant_type=refresh_token&refresh_token=1//0gSECRETVALUE&client_secret=abcd1234")["text"]
big = b'{"max_tokens": 1024, "client_secret": "opaque-client-secret-xyz", "padding": "' + b"a" * 600000 + b'"}'
truncated = llm_dump._decode(big)["text"]
sse = llm_dump._decode(b'data: {"api_key": "opaque-sse-key"}' + bytes([10, 10]))["text"]
print(json.dumps({
    "form": form,
    "formCode": llm_dump._decode(b"grant_type=authorization_code&code=opaque-code-value&note=sk-ant-api03-OPAQUEFORMVALUE")["text"],
    "truncated_secret_kept": "opaque-client-secret-xyz" in truncated,
    "truncated_max_tokens_kept": '"max_tokens": 1024' in truncated,
    "sse": sse,
    "maxTokens": capture_state.redact_text('{"maxTokens": 4096, "MAX_THINKING_TOKENS": 8000}'),
    "refresh": capture_state.redact_text('{"refresh_token": "opaque-refresh-value"}'),
    "args": capture_state.redact_text('args = ["--api-key", "opaque123"]'),
    "dotCredentials": capture_state.is_sensitive_path(".credentials.json"),
    "dotClaudeJson": capture_state.is_sensitive_path(".claude.json"),
    "plainSettings": capture_state.is_sensitive_path("settings.json"),
}))
`;

function runKeyRulesProbe(): Record<string, unknown> {
  const file = join(work, "key-rules-probe.py");
  writeFileSync(file, KEY_RULES_PROBE, "utf-8");
  const result = run("python3", [file, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe("redaction of non-JSON bodies and free text", () => {
  it("redacts key-named credentials in form bodies, SSE streams and bodies cut at MAX_BODY", () => {
    const probe = runKeyRulesProbe();
    const form = String(probe.form);
    expect(form).not.toContain("1//0gSECRETVALUE");
    expect(form).not.toContain("abcd1234");
    expect(form).toContain("grant_type=refresh_token");
    expect(String(probe.formCode)).not.toContain("opaque-code-value");
    expect(String(probe.formCode)).not.toContain("OPAQUEFORMVALUE");
    expect(String(probe.formCode)).toContain("grant_type=authorization_code");
    expect(String(probe.sse)).not.toContain("opaque-sse-key");
    expect(probe.truncated_secret_kept).toBe(false);
    expect(probe.truncated_max_tokens_kept).toBe(true);
  });

  it("keeps count fields, redacts secrets in argument lists and refresh tokens, and flags dot-prefixed credential files", () => {
    const probe = runKeyRulesProbe();
    expect(String(probe.maxTokens)).toContain("4096");
    expect(String(probe.maxTokens)).toContain("8000");
    expect(String(probe.refresh)).not.toContain("opaque-refresh-value");
    expect(String(probe.args)).not.toContain("opaque123");
    expect(probe.dotCredentials).toBe(true);
    expect(probe.dotClaudeJson).toBe(true);
    expect(probe.plainSettings).toBe(false);
  });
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

describe("llm_dump.py redaction", () => {
  it("redacts credential values and keeps model settings and schema properties", () => {
    const probe = join(work, "redact-probe.py");
    writeFileSync(probe, REDACT_PROBE, "utf-8");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      max_tokens: 1024,
      max_completion_tokens: 64,
      authorization: "[REDACTED]",
      access_token: "[REDACTED]",
      prose: "token limit and basic formatting",
      session_id: { type: "string" },
    });
  });

  it("keeps max_tokens through capture, so compare_traces reports a settings change", () => {
    const probe = join(work, "capture-probe.py");
    writeFileSync(probe, CAPTURE_PROBE, "utf-8");
    const refJsonl = join(work, "capture-ref.jsonl");
    const candJsonl = join(work, "capture-cand.jsonl");
    const capture = run("python3", [probe, FEATURE_SCRIPTS, refJsonl, candJsonl], {
      env: { PYTHONPATH: mitmproxyStub() },
    });
    expect(capture.status, capture.stderr).toBe(0);

    const refNormalized = run("python3", [NORMALIZE, refJsonl]);
    const candNormalized = run("python3", [NORMALIZE, candJsonl]);
    expect(refNormalized.status, refNormalized.stderr).toBe(0);
    expect(candNormalized.status, candNormalized.stderr).toBe(0);
    const refPath = join(work, "capture-ref.json");
    const candPath = join(work, "capture-cand.json");
    writeFileSync(refPath, refNormalized.stdout, "utf-8");
    writeFileSync(candPath, candNormalized.stdout, "utf-8");

    const compared = run("python3", [COMPARE, refPath, candPath]);
    expect(compared.status, compared.stdout).toBe(1);
    expect(compared.stdout).toContain("body_values");
  });
});

describe("run_tmux_capture.sh session lifetime", () => {
  function tmuxRun(name: string, keepSession: string) {
    const binDir = join(work, `${name}-bin`);
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "tmux");
    writeFileSync(fake, FAKE_TMUX, "utf-8");
    chmodSync(fake, 0o755);
    const log = join(work, `${name}.log`);
    const outDir = join(work, name);
    const result = run("bash", [TMUX_CAPTURE, outDir, "echo", "hi"], {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TMUX_LOG: log,
        REPRO_TMUX_SETTLE_SECONDS: "0",
        REPRO_TMUX_KEEP_SESSION: keepSession,
        // The guard tests as a provider session would set it; the script refuses when it is non-empty.
        OMC_PROVIDER: "",
      },
    });
    return {
      result,
      calls: readFileSync(log, "utf-8"),
      session: join(outDir, "tmux-session.txt"),
    };
  }

  it("kills the session on exit and lists no attach command by default", () => {
    const { result, calls, session } = tmuxRun("tmux-default", "");
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toContain("kill-session");
    expect(readFileSync(session, "utf-8")).not.toContain("attach=");
  });

  it("keeps the pane of a command that exits at once: remain-on-exit is set before the command starts", () => {
    const { result, calls } = tmuxRun("tmux-remain", "");
    expect(result.status, result.stderr).toBe(0);
    const lines = calls.trim().split("\n");
    const remain = lines.findIndex((line) => line.includes("remain-on-exit on"));
    const respawn = lines.findIndex((line) => line.startsWith("respawn-pane"));
    expect(remain).toBeGreaterThanOrEqual(0);
    expect(respawn).toBeGreaterThan(remain);
  });

  it("keeps the session and lists attach and kill commands with REPRO_TMUX_KEEP_SESSION=1", () => {
    const { result, calls, session } = tmuxRun("tmux-keep", "1");
    expect(result.status, result.stderr).toBe(0);
    expect(calls).not.toContain("kill-session");
    const text = readFileSync(session, "utf-8");
    expect(text).toContain("attach=tmux attach -t repro-");
    expect(text).toContain("kill=tmux kill-session -t repro-");
  });
});

describe("skill docs resolve their scripts without CLAUDE_SKILL_DIR", () => {
  const CASES = [
    { skill: "agent-reproduce-feature", file: join(FEATURE_SKILL, "SKILL.md") },
    { skill: "agent-reproduce-feature", file: join(FEATURE_SKILL, "references", "capture-workflow.md") },
    { skill: "agent-reproduce-align", file: join(ALIGN_SKILL, "SKILL.md") },
  ];

  it.each(CASES)("$skill: $file", ({ skill, file }) => {
    const text = readFileSync(file, "utf-8");
    expect(text).not.toMatch(/\$\{CLAUDE_SKILL_DIR\}\/scripts\//);
    const blocks = [...text.matchAll(/```sh\n([\s\S]*?)```/g)]
      .map((match) => match[1])
      .filter((block) => block.includes('"$H/scripts/'));
    expect(blocks.length).toBeGreaterThan(0);

    // A compacted plugin install: the full body and its scripts sit under the plugin root.
    const pluginRoot = join(work, `compact-${skill}`);
    const compactSkill = join(pluginRoot, "skills", skill);
    cpSync(join(REPO_ROOT, "skills", skill, "scripts"), join(compactSkill, "scripts"), { recursive: true });
    const sourceSkill = join(REPO_ROOT, "skills", skill);

    for (const block of blocks) {
      const resolver = block.split("\n").find((line) => line.startsWith("for H in "));
      expect(resolver, `no resolver line in block:\n${block}`).toBeDefined();
      expect(resolveScripts(resolver as string, { CLAUDE_PLUGIN_ROOT: pluginRoot })).toBe(compactSkill);
      expect(resolveScripts(resolver as string, { CLAUDE_SKILL_DIR: sourceSkill })).toBe(sourceSkill);
    }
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

// llm_dump redaction of query strings, credential-named body keys and count settings.
const LLM_REDACT_PROBE = `import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import llm_dump

url = llm_dump._redact_url("https://generativelanguage.googleapis.com/v1beta/AIzaSyPATHKEY0123456789abcdef/models/x:generateContent?key=AIzaSyA1234567890abcdefghijk&alt=sse&api_key=abc123&sig=opaque-sig&signature=opaque-signature&foo=Bearer%20abcdefghijklmnopqrstuvwxyz0123")
body = {
    "apiKey": "opaque-api-key-1",
    "accessToken": "opaque-access-2",
    "refreshTokens": ["opaque-refresh-3"],
    "auth_token": "opaque-auth-4",
    "session_token": "opaque-session-5",
    "private_key": "opaque-private-6",
    "secret_key": "opaque-secret-7",
    "openai_api_key": "opaque-openai-8",
    "credentials": {"user": "opaque-user-9"},
    "max_tokens_per_minute": 5000,
    "maxTokensPerRequest": 4096,
    "token_count": 12,
    "max_tokens": 1024,
    "session_id": "keep-session-id",
    "token_limits": [1, 2],
    "tokens": {"a": 1},
    "max_tokens_per_minute_label": "5000",
}
decoded = llm_dump._decode(json.dumps(body).encode("utf-8"))["json"]
print(json.dumps({"url": url, "body": decoded}))
`;

// capture_state text redaction: credential names are replaced, count settings keep their values.
const CAPTURE_STATE_REDACT_PROBE = `import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import capture_state

print(capture_state.redact_text("max_tokens_per_minute = 5000\\nmaxTokensPerRequest: 4096\\napi_key = opaque-cs-key\\n--api-key opaque-flag-key"))
`;

const CAPTURE_STATE_SINGULAR_PROBE = `import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import capture_state

print(capture_state.redact_text("model_auto_compact_token_limit = 100000\\nmaxTokenCount = 512\\napi_key = opaque-singular-key"))
`;

describe("llm_dump.py and capture_state.py credential names", () => {
  it("redacts credential query values and credential-named body keys, and keeps count settings", () => {
    const probe = join(work, "llm-names-probe.py");
    writeFileSync(probe, LLM_REDACT_PROBE, "utf-8");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    const { url, body } = JSON.parse(result.stdout);
    expect(url).not.toContain("AIzaSy");
    expect(url).not.toContain("abc123");
    expect(url).not.toContain("PATHKEY0123456789abcdef");
    expect(url).not.toContain("opaque-sig");
    expect(url).not.toContain("abcdefghijklmnopqrstuvwxyz0123");
    expect(url).toContain("alt=sse");
    expect(body).toEqual({
      apiKey: "[REDACTED]",
      accessToken: "[REDACTED]",
      refreshTokens: "[REDACTED]",
      auth_token: "[REDACTED]",
      session_token: "[REDACTED]",
      private_key: "[REDACTED]",
      secret_key: "[REDACTED]",
      openai_api_key: "[REDACTED]",
      credentials: "[REDACTED]",
      max_tokens_per_minute: 5000,
      maxTokensPerRequest: 4096,
      token_count: 12,
      max_tokens: 1024,
      session_id: "keep-session-id",
      token_limits: [1, 2],
      tokens: { a: 1 },
      max_tokens_per_minute_label: "5000",
    });
  });

  it("keeps the value of a count setting in capture_state text redaction and still redacts api keys", () => {
    const probe = join(work, "cs-names-probe.py");
    writeFileSync(probe, CAPTURE_STATE_REDACT_PROBE, "utf-8");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("max_tokens_per_minute = 5000");
    expect(result.stdout).toContain("maxTokensPerRequest: 4096");
    expect(result.stdout).not.toContain("opaque-cs-key");
    expect(result.stdout).not.toContain("opaque-flag-key");
  });

  it("keeps the value of a singular token count or limit setting in capture_state text redaction", () => {
    const probe = join(work, "cs-singular-probe.py");
    writeFileSync(probe, CAPTURE_STATE_SINGULAR_PROBE, "utf-8");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("model_auto_compact_token_limit = 100000");
    expect(result.stdout).toContain("maxTokenCount = 512");
    expect(result.stdout).not.toContain("opaque-singular-key");
  });

  it("does not leave __pycache__ in the tracked skill scripts when the probes import the modules", () => {
    const cache = join(FEATURE_SCRIPTS, "__pycache__");
    rmSync(cache, { recursive: true, force: true });
    const probe = join(work, "pycache-probe.py");
    writeFileSync(probe, REDACT_PROBE, "utf-8");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(cache)).toBe(false);
  });
});

describe("capture_state.py roots", () => {
  it("snapshots the Codex state root named by CODEX_HOME, as claude-code honours CLAUDE_CONFIG_DIR", () => {
    const codexHome = join(work, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), "model = 'x'\n", "utf-8");
    const out = join(work, "codex-state");
    const result = run("python3", [CAPTURE_STATE, "snapshot", out, "--agent", "codex"], {
      env: { CODEX_HOME: codexHome, HOME: join(work, "codex-empty-home") },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(out, "state-manifest.json"), "utf-8")).root).toBe(realpathSync(codexHome));
  });

  it("warns on stderr when the state root does not exist, so an empty snapshot is not read as no change", () => {
    const result = run("python3", [CAPTURE_STATE, "snapshot", join(work, "codex-missing"), "--agent", "codex"], {
      env: { CODEX_HOME: join(work, "no-such-codex-home") },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("does not exist");
  });
});

describe("compare_traces.py request pairing", () => {
  const message = { role: "user", content_hash: "h-user" };
  const haiku = {
    method: "POST",
    url_path: "/v1/messages",
    model: "haiku",
    stream: true,
    response_status: 200,
    body_keys: ["messages", "model"],
    body_values: {},
    messages: [message],
    tools: [],
  };
  const main = {
    ...haiku,
    model: "main",
    tools: [{ name: "read_file", type: "custom", description_hash: "d1", required: ["path"], properties: {}, schema: {} }],
  };

  it("pairs requests by method, path and model, so an extra auxiliary call is reported alone", () => {
    const ref = join(work, "pair-ref.json");
    const cand = join(work, "pair-cand.json");
    writeFileSync(ref, JSON.stringify({ request_count: 2, requests: [haiku, main] }), "utf-8");
    writeFileSync(cand, JSON.stringify({ request_count: 1, requests: [main] }), "utf-8");
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("request[0].missing_in_right");
    expect(result.stdout).not.toContain("tools_count");
    expect(result.stdout).not.toContain("message_roles");
  });

  it("still compares the tool schema of a target request whose model and path differ from the reference", () => {
    const ref = join(work, "pair-loose-ref.json");
    const cand = join(work, "pair-loose-cand.json");
    const target = { ...main, model: "qwen3-coder", url_path: "/v1/chat/completions", tools: [{ ...main.tools[0], required: [] }] };
    writeFileSync(ref, JSON.stringify({ request_count: 1, requests: [main] }), "utf-8");
    writeFileSync(cand, JSON.stringify({ request_count: 1, requests: [target] }), "utf-8");
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("tool[read_file].required");
    expect(result.stdout).toContain("request[0].model");
    expect(result.stdout).not.toContain("missing_in_right");
    expect(result.stdout).not.toContain("extra_in_right");
  });

  it("does not pair a no-tools auxiliary call with the main call that shares its method, path and model", () => {
    const ref = join(work, "pair-aux-ref.json");
    const cand = join(work, "pair-aux-cand.json");
    const aux = { ...haiku, model: "main" };
    writeFileSync(ref, JSON.stringify({ request_count: 2, requests: [aux, main] }), "utf-8");
    writeFileSync(cand, JSON.stringify({ request_count: 1, requests: [main] }), "utf-8");
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("request[0].missing_in_right");
    expect(result.stdout).not.toContain("tools_missing_in_right");
    expect(result.stdout).not.toContain("tools_count");
  });

  it("pairs a target request whose model, path and tool set all differ by shared tool names, and reports the missing tool", () => {
    const ref = join(work, "pair-overlap-ref.json");
    const cand = join(work, "pair-overlap-cand.json");
    const readTool = { name: "read_file", type: "custom", description_hash: "d1", required: ["path"], properties: {}, schema: {} };
    const applyTool = { name: "apply_patch", type: "custom", description_hash: "d2", required: [], properties: {}, schema: {} };
    const reference = { ...main, tools: [readTool, applyTool] };
    const target = { ...main, model: "qwen3-coder", url_path: "/v1/chat/completions", tools: [{ ...readTool, required: [] }] };
    writeFileSync(ref, JSON.stringify({ request_count: 1, requests: [reference] }), "utf-8");
    writeFileSync(cand, JSON.stringify({ request_count: 1, requests: [target] }), "utf-8");
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("tools_missing_in_right: ['apply_patch']");
    expect(result.stdout).toContain("tool[read_file].required");
    expect(result.stdout).not.toContain("request[0].missing_in_right");
    expect(result.stdout).not.toContain("request[0].extra_in_right");
  });
});

describe("run_tmux_capture.sh pane environment and file modes", () => {
  function tmuxEnvRun(name: string, extraEnv: Record<string, string>) {
    const binDir = join(work, `${name}-bin`);
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "tmux");
    writeFileSync(fake, FAKE_TMUX, "utf-8");
    chmodSync(fake, 0o755);
    const log = join(work, `${name}.log`);
    const outDir = join(work, name);
    const result = run("bash", [TMUX_CAPTURE, outDir, "echo", "hi"], {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TMUX_LOG: log,
        REPRO_TMUX_SETTLE_SECONDS: "0",
        REPRO_TMUX_KEEP_SESSION: "",
        OMC_PROVIDER: "",
        ...extraEnv,
      },
    });
    return { result, calls: readFileSync(log, "utf-8"), env: existsSync(`${log}.env`) ? readFileSync(`${log}.env`, "utf-8") : "", outDir };
  }

  it("passes the proxy and CA variables of the caller into the pane, which a running tmux server would not inherit", () => {
    const { result, calls, env } = tmuxEnvRun("tmux-proxy", {
      HTTPS_PROXY: "http://127.0.0.1:18080",
      NODE_EXTRA_CA_CERTS: "/tmp/mitm-ca.pem",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(env).toContain("export HTTPS_PROXY=http://127.0.0.1:18080");
    expect(env).toContain("export NODE_EXTRA_CA_CERTS=/tmp/mitm-ca.pem");
    expect(calls).not.toContain("HTTPS_PROXY=");
  });

  it("writes its output files readable by the owner only", () => {
    const { result, outDir } = tmuxEnvRun("tmux-modes", {});
    expect(result.status, result.stderr).toBe(0);
    for (const file of ["command.txt", "tmux-pane.txt", "tmux-session.txt"]) {
      expect(statSync(join(outDir, file)).mode & 0o077, file).toBe(0);
    }
  });
});

describe("run_with_mitm.sh redaction of env.txt", () => {
  it("keeps a flag value, a quoted header value and a spaced NAME=value out of env.txt", async () => {
    const port = await freePort();
    const binDir = join(work, "mitm-redact-bin");
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "mitmdump");
    writeFileSync(fake, FAKE_MITMDUMP, "utf-8");
    chmodSync(fake, 0o755);
    const home = join(work, "mitm-redact-home");
    mkdirSync(home, { recursive: true });
    const outDir = join(work, "mitm-redact-run");
    const result = run(
      "bash",
      [
        join(FEATURE_SCRIPTS, "run_with_mitm.sh"),
        outDir,
        "--",
        "echo",
        "--api-key",
        "opaque7f3a",
        "Authorization: Bearer opaque7f3b",
        "SECRET_TOKEN=a b-secret",
      ],
      {
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          HOME: home,
          REPRO_PROXY_PORT: String(port),
          REPRO_MITM_DRAIN_SECONDS: "0",
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const envText = readFileSync(join(outDir, "env.txt"), "utf-8");
    expect(envText).toContain("command=");
    expect(envText).not.toContain("opaque7f3a");
    expect(envText).not.toContain("opaque7f3b");
    expect(envText).not.toContain("b-secret");
  }, 90_000);

  it("redacts a password given as --password=value or as NAME=value", async () => {
    const port = await freePort();
    const binDir = join(work, "mitm-password-bin");
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "mitmdump");
    writeFileSync(fake, FAKE_MITMDUMP, "utf-8");
    chmodSync(fake, 0o755);
    const home = join(work, "mitm-password-home");
    mkdirSync(home, { recursive: true });
    const outDir = join(work, "mitm-password-run");
    const result = run("bash", [join(FEATURE_SCRIPTS, "run_with_mitm.sh"), outDir, "--", "echo", "--password=opaque16a", "DB_PASSWORD=opaque16b"], {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: home,
        REPRO_PROXY_PORT: String(port),
        REPRO_MITM_DRAIN_SECONDS: "0",
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const envText = readFileSync(join(outDir, "env.txt"), "utf-8");
    expect(envText).not.toContain("opaque16a");
    expect(envText).not.toContain("opaque16b");
  }, 90_000);
});

describe("agent-reproduce docs", () => {
  it("runs each state-capture command as its own block that resolves H, because a shell variable does not survive a separate call", () => {
    const text = readFileSync(join(FEATURE_SKILL, "references", "capture-workflow.md"), "utf-8");
    const blocks = text.split("```").filter((_, index) => index % 2 === 1);
    const found: string[] = [];
    for (const needle of ["snapshot OUT_DIR/state-before", "snapshot OUT_DIR/state-after", "diff OUT_DIR/state-before"]) {
      const block = blocks.find((entry) => entry.includes(needle)) ?? "";
      found.push(block);
      expect(block, needle).toContain("capture_state.py");
      expect(block, needle).toContain("for H in");
    }
    expect(new Set(found).size, "each state command sits in its own block").toBe(3);
  });

  it("names CODEX_HOME as the codex state root in the capture table and in SKILL.md", () => {
    expect(readFileSync(join(FEATURE_SKILL, "references", "capture-workflow.md"), "utf-8")).toContain("`CODEX_HOME`");
    expect(readFileSync(join(FEATURE_SKILL, "SKILL.md"), "utf-8")).toContain("CODEX_HOME");
  });

  it("says that the default tmux run is a startup snapshot, next to the Claude Code example", () => {
    expect(readFileSync(join(FEATURE_SKILL, "SKILL.md"), "utf-8")).toContain("2 seconds");
  });

  it("says the HTTP and terminal captures are separate runs, not one combined recipe", () => {
    expect(readFileSync(join(FEATURE_SKILL, "SKILL.md"), "utf-8")).toMatch(/separate runs/);
  });
});

// The paired runner's branches: identical, differing, empty, unreadable and state-snapshot outcomes.
describe("run_pair_capture.sh outcomes", () => {
  function pairRun(name: string, port: number, reference: string, target: string, extraEnv: Record<string, string> = {}) {
    const binDir = join(work, `${name}-bin`);
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "mitmdump");
    writeFileSync(fake, FAKE_MITMDUMP, "utf-8");
    chmodSync(fake, 0o755);
    const home = join(work, `${name}-home`);
    mkdirSync(home, { recursive: true });
    const outDir = join(work, name);
    const result = run("bash", [join(ALIGN_SCRIPTS, "run_pair_capture.sh"), outDir, reference, target], {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: home,
        REPRO_PROXY_PORT: String(port),
        REPRO_MITM_DRAIN_SECONDS: "0",
        OMC_PROVIDER: "",
        ...extraEnv,
      },
    });
    return { result, outDir };
  }

  // A one-record capture file; the wrapped command copies it into REPRO_CAPTURE_OUT, which run_with_mitm.sh sets.
  function capture(name: string, body: object): string {
    const path = join(work, `${name}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({ request: { method: "POST", url: "https://x/v1/messages", headers: {}, body: { json: body } }, response: { status_code: 200 } }) + "\n",
      "utf-8",
    );
    return `cp '${path}' "$REPRO_CAPTURE_OUT"`;
  }

  const baseBody = {
    model: "claude-test",
    stream: true,
    max_tokens: 1024,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "read_file", description: "read", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
  };
  const laxBody = {
    ...baseBody,
    tools: [{ ...baseBody.tools[0], input_schema: { ...baseBody.tools[0].input_schema, required: [] } }],
  };

  it("reports identical captures as compare_status=0 and exits 0", async () => {
    const same = capture("pair-same", baseBody);
    const { result, outDir } = pairRun("pair-same", await freePort(), same, same);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("compare_status=0");
    expect(readFileSync(join(outDir, "trace.diff"), "utf-8")).toContain("No normalized trace differences found.");
  }, 120_000);

  it("reports a differing tool schema as compare_status=1 and names the tool in trace.diff", async () => {
    const { result, outDir } = pairRun("pair-lax", await freePort(), capture("pair-ref-lax", baseBody), capture("pair-lax", laxBody));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("compare_status=1");
    expect(readFileSync(join(outDir, "trace.diff"), "utf-8")).toContain("read_file");
  }, 120_000);

  it("refuses to compare two empty captures", async () => {
    const { result, outDir } = pairRun("pair-empty", await freePort(), "true", "true");
    expect(result.status).toBe(1);
    expect(readFileSync(join(outDir, "trace.diff"), "utf-8")).toContain("Both captures produced empty traces.");
  }, 120_000);

  it("marks a capture that cannot be normalized as compare_status=2", async () => {
    const { result, outDir } = pairRun("pair-missing", await freePort(), 'rm -f "$REPRO_CAPTURE_OUT"', "true");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("compare_status=2");
    expect(readFileSync(join(outDir, "trace.diff"), "utf-8")).toContain("Trace normalization failed.");
  }, 120_000);

  it("snapshots the reference state before and after its run when REPRO_REFERENCE_AGENT is set", async () => {
    const claudeDir = join(work, "pair-state-claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{"theme":"dark"}\n', "utf-8");
    const same = capture("pair-state", baseBody);
    const { outDir } = pairRun("pair-state", await freePort(), same, same, {
      REPRO_REFERENCE_AGENT: "claude-code",
      CLAUDE_CONFIG_DIR: claudeDir,
    });
    expect(existsSync(join(outDir, "reference", "state-before", "state-manifest.json"))).toBe(true);
    expect(existsSync(join(outDir, "reference", "state-after", "state-manifest.json"))).toBe(true);
    expect(existsSync(join(outDir, "reference", "state-diff", "state-diff.md"))).toBe(true);
  }, 120_000);

  // The exit rule: a side whose command failed makes the run fail, even when the two traces agree.
  it("exits 1 with reference_status=3 when the reference command failed after writing a trace identical to the target's", async () => {
    const same = capture("pair-exit", baseBody);
    const { result } = pairRun("pair-exit-ref", await freePort(), `${same}; exit 3`, same);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("reference_status=3");
    expect(result.stdout).toContain("target_status=0");
    expect(result.stdout).toContain("compare_status=0");
  }, 120_000);

  it("exits 1 with target_status=3 when the target command failed after writing a trace identical to the reference's", async () => {
    const same = capture("pair-exit-t", baseBody);
    const { result } = pairRun("pair-exit-target", await freePort(), same, `${same}; exit 3`);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("reference_status=0");
    expect(result.stdout).toContain("target_status=3");
    expect(result.stdout).toContain("compare_status=0");
  }, 120_000);
});

// llm_dump redacts by key name. A JSON-Schema property named like a credential is a tool parameter, not a secret.
const PROPERTY_PROBE = `import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import llm_dump

body = {"tools": [{"name": "login", "input_schema": {"type": "object", "properties": {
    "token": {"type": "string", "minLength": 1},
    "apiKey": {"type": "string", "description": "key name"},
    "password": {"type": "string"},
}}}]}
decoded = llm_dump._decode(json.dumps(body).encode("utf-8"))["json"]
print(json.dumps(decoded["tools"][0]["input_schema"]["properties"], sort_keys=True))
`;

const DEFS_PROBE = `import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import llm_dump

body = {"tools": [{"name": "login", "input_schema": {"type": "object", "$defs": {"Token": {"type": "string", "minLength": 8}},
    "properties": {"credentials": {"$ref": "#/$defs/Token"}}}}]}
decoded = llm_dump._decode(json.dumps(body).encode("utf-8"))["json"]
print(json.dumps(decoded["tools"][0]["input_schema"]["$defs"], sort_keys=True))
`;

describe("llm_dump.py schema property names", () => {
  it("keeps the definition of a tool parameter named token, apiKey or password, so the schema diff can see it", () => {
    const probe = join(work, "property-probe.py");
    writeFileSync(probe, PROPERTY_PROBE, "utf-8");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      apiKey: { type: "string", description: "key name" },
      password: { type: "string" },
      token: { type: "string", minLength: 1 },
    });
  });

  it("keeps a $defs definition named like a credential, so a schema diff can see it", () => {
    const probe = join(work, "defs-probe.py");
    writeFileSync(probe, DEFS_PROBE, "utf-8");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ Token: { type: "string", minLength: 8 } });
  });
});

// llm_dump's response and error hooks, one flow each, with credentials in the headers and the URL.
const HOOK_PROBE = `import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import llm_dump


class Obj:
    def __init__(self, **fields):
        self.__dict__.update(fields)


def flow(url, response, error=None):
    request = Obj(
        method="POST",
        pretty_url=url,
        headers={
            "authorization": "Bearer SECRETBEARER0123456789abcdef",
            "x-api-key": "sk-ant-SECRETHEADER123456789",
            "cookie": "session=SECRETCOOKIE",
            "content-type": "application/json",
        },
        content=json.dumps({"model": "claude-test", "messages": [{"role": "user", "content": "hi"}]}).encode("utf-8"),
    )
    return Obj(request=request, response=response, error=error)


answer = Obj(
    status_code=200,
    headers={"content-type": "application/json", "set-cookie": "sid=SECRETSETCOOKIE"},
    content=b'{"ok": true}',
)
llm_dump.response(flow("https://api.example.test/v1/messages?key=AIzaSECRETURLKEY0123456789abcd&page=2", answer))
llm_dump.error(flow("https://api.example.test/v1/messages?page=3", None, Obj(msg="connection reset")))
`;

describe("llm_dump.py capture records", () => {
  it("writes response and error records without credentials, and the file owner-only", () => {
    const probe = join(work, "hook-probe.py");
    writeFileSync(probe, HOOK_PROBE, "utf-8");
    const out = join(work, "hook-capture", "http.jsonl");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub(), REPRO_CAPTURE_OUT: out } });
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(out, "utf-8");
    for (const secret of ["SECRETBEARER", "SECRETHEADER", "SECRETCOOKIE", "SECRETSETCOOKIE", "SECRETURLKEY"]) {
      expect(text).not.toContain(secret);
    }
    expect(statSync(out).mode & 0o777).toBe(0o600);
    const [responseLine, errorLine] = text.trim().split("\n").map((line) => JSON.parse(line));
    expect(responseLine.response.status_code).toBe(200);
    expect(responseLine.request.headers.authorization).toBe("[REDACTED]");
    expect(responseLine.request.url).toContain("page=2");
    expect(errorLine.response).toBeNull();
    expect(errorLine.error).toBe("connection reset");
  });
});

// Text rules of capture_state.py and llm_dump.py: a PKCS#8 key, a password in a URL and a credential-named array.
const RULES_PROBE = `import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import capture_state
import llm_dump

pem = "-----BEGIN PRIVATE KEY-----" + chr(10) + "OPAQUEPKCS8BODY" + chr(10) + "-----END PRIVATE KEY-----"
print(json.dumps({
    "pemState": capture_state.redact_text(pem),
    "pemLlm": llm_dump._redact_text(pem),
    "url": capture_state.redact_text("db = postgres://app:opaque-db-pass@db.local/x"),
    "quotedArray": capture_state.redact_text('{"api_keys": ["opaque-key-a", "opaque-key-b"]}'),
    "plainArray": capture_state.redact_text('{"tags": ["alpha", "beta"]}'),
}))
`;

describe("capture_state.py and llm_dump.py text rules", () => {
  it("redacts a PKCS#8 private key, a password in a URL and every element of a credential-named array", () => {
    const probe = join(work, "rules-probe.py");
    writeFileSync(probe, RULES_PROBE, "utf-8");
    const result = run("python3", [probe, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout) as Record<string, string>;
    expect(out.pemState).not.toContain("OPAQUEPKCS8BODY");
    expect(out.pemLlm).not.toContain("OPAQUEPKCS8BODY");
    expect(out.url).not.toContain("opaque-db-pass");
    expect(out.url).toContain("app:<redacted>@db.local");
    expect(out.quotedArray).not.toContain("opaque-key-a");
    expect(out.quotedArray).not.toContain("opaque-key-b");
    expect(out.plainArray).toContain('["alpha", "beta"]');
  });
});

describe("capture_state.py sensitive directories and diff fences", () => {
  it("keeps the text of files under paste-cache, tool-results and the other sensitive directories, and of a token with no known prefix, out of the snapshot", () => {
    const root = join(work, "sensitive-root");
    const dirs = ["paste-cache", "tool-results", "uploads", "file-history", "shell-snapshots", "credentials"];
    for (const dir of dirs) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "item.txt"), `opaque-${dir}-secret\n`, "utf-8");
    }
    const out = join(work, "sensitive-snapshot");
    const result = run("python3", [CAPTURE_STATE, "snapshot", out, "--agent", "claude-code", "--root", root]);
    expect(result.status, result.stderr).toBe(0);
    const manifest = readFileSync(join(out, "state-manifest.json"), "utf-8");
    for (const dir of dirs) {
      expect(manifest).toContain(`${dir}/item.txt`);
      expect(manifest).not.toContain(`opaque-${dir}-secret`);
    }
    expect(JSON.stringify(JSON.parse(manifest))).toContain('"text_status":"sensitive_path"');
  });

  it("fences a file's text with a fence longer than any backtick run in it, so the text cannot close the block early", () => {
    const rootBefore = join(work, "fence-root-before");
    const rootAfter = join(work, "fence-root-after");
    mkdirSync(rootBefore, { recursive: true });
    mkdirSync(rootAfter, { recursive: true });
    writeFileSync(join(rootAfter, "notes.md"), "before\n```\nOPAQUE-AFTER-FENCE\n", "utf-8");
    const before = join(work, "fence-before");
    const after = join(work, "fence-after");
    const diffDir = join(work, "fence-diff");
    const snapBefore = run("python3", [CAPTURE_STATE, "snapshot", before, "--agent", "codex", "--root", rootBefore]);
    expect(snapBefore.status, snapBefore.stderr).toBe(0);
    const snapAfter = run("python3", [CAPTURE_STATE, "snapshot", after, "--agent", "codex", "--root", rootAfter]);
    expect(snapAfter.status, snapAfter.stderr).toBe(0);
    const diff = run("python3", [CAPTURE_STATE, "diff", before, after, "--out-dir", diffDir]);
    expect(diff.status, diff.stderr).toBe(0);
    const diffMarkdown = readFileSync(join(diffDir, "state-diff.md"), "utf-8");
    expect(diffMarkdown).toMatch(/^````$/m);
    expect(diffMarkdown).toContain("OPAQUE-AFTER-FENCE");
  });
});

// Comparisons added to normalize_trace.py and compare_traces.py: settings, tool definitions, other body formats and digests.
describe("normalize_trace.py and compare_traces.py comparisons", () => {
  const settingCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ["reasoning", { reasoning: { effort: "low" } }, { reasoning: { effort: "high" } }],
    ["thinking", { thinking: { type: "enabled", budget_tokens: 1024 } }, { thinking: { type: "enabled", budget_tokens: 2048 } }],
    ["max_output_tokens", { max_output_tokens: 1024 }, { max_output_tokens: 2048 }],
    ["stop_sequences", { stop_sequences: ["END"] }, { stop_sequences: ["STOP"] }],
    ["text", { text: { format: { type: "json_object" } } }, { text: { format: { type: "text" } } }],
    ["output_config", { output_config: { effort: "low" } }, { output_config: { effort: "high" } }],
  ];
  for (const [key, refSettings, candSettings] of settingCases) {
    it(`reports a different ${key} as a body_values difference`, () => {
      const body = (settings: Record<string, unknown>) => ({ model: "gpt-test", stream: true, input: "hi", ...settings });
      const ref = normalizedFile(requestTrace(`setting-${key}-ref.jsonl`, { json: body(refSettings) }, "https://x/v1/responses"));
      const cand = normalizedFile(requestTrace(`setting-${key}-cand.jsonl`, { json: body(candSettings) }, "https://x/v1/responses"));
      const result = run("python3", [COMPARE, ref, cand]);
      expect(result.status, result.stdout).toBe(1);
      expect(result.stdout).toContain("body_values");
    });
  }

  it("reports a different tool format as a difference of the tool definition", () => {
    const tool = (grammar: string) => ({ type: "custom", name: "apply_patch", format: { type: "grammar", syntax: "lark", definition: grammar } });
    const body = (grammar: string) => ({ model: "gpt-test", stream: true, input: "hi", tools: [tool(grammar)] });
    const ref = normalizedFile(requestTrace("tool-format-ref.jsonl", { json: body("A") }, "https://x/v1/responses"));
    const cand = normalizedFile(requestTrace("tool-format-cand.jsonl", { json: body("B") }, "https://x/v1/responses"));
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("extra_hash");
  });

  it("reads a Gemini body's contents and function declarations, so a different conversation is a content_hash difference", () => {
    const url = "https://x/v1beta/models/gemini:generateContent";
    const gemini = (text: string) => ({
      contents: [{ role: "user", parts: [{ text }] }],
      tools: [{ functionDeclarations: [{ name: "read_file", parameters: { type: "OBJECT", properties: { path: { type: "STRING" } }, required: ["path"] } }] }],
    });
    const ref = normalizedFile(requestTrace("gemini-ref.jsonl", { json: gemini("list the files") }, url));
    const cand = normalizedFile(requestTrace("gemini-cand.jsonl", { json: gemini("delete the files") }, url));
    const trace = JSON.parse(readFileSync(ref, "utf-8"));
    expect(trace.requests[0].messages.map((message: { role: string }) => message.role)).toEqual(["user"]);
    expect(trace.requests[0].tools.map((tool: { name: string }) => tool.name)).toEqual(["read_file"]);
    expect(trace.requests[0].tools[0].required).toEqual(["path"]);
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("content_hash");
  });
});

describe("normalize_trace.py bodies that are not compared as text", () => {
  function bodyTrace(file: string, body: object): string {
    const path = join(work, file);
    writeFileSync(path, JSON.stringify({ request: { method: "POST", url: "https://x/v1/messages", headers: {}, body }, response: { status_code: 200 } }) + "\n", "utf-8");
    return normalizedFile(path);
  }

  it("gives two bodies that are not UTF-8 different digests when their base64 differs", () => {
    const ref = bodyTrace("b64-ref.jsonl", { kind: "base64", base64: "AAEC", truncated: false });
    const cand = bodyTrace("b64-cand.jsonl", { kind: "base64", base64: "AAED", truncated: false });
    const result = run("python3", [COMPARE, ref, cand]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("body_text");
  });

  it("keeps the digest and length of the whole body when llm_dump cuts a body at the capture limit", () => {
    const snippet = `import hashlib
import json
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import llm_dump

near = b"x" * 600000 + b"A"
far = b"x" * 600000 + b"B"
a = llm_dump._decode(near)
b = llm_dump._decode(far)
print(json.dumps({
    "truncated": a["truncated"],
    "same_text": a["text"] == b["text"],
    "sha256": a["sha256"],
    "expected": hashlib.sha256(near).hexdigest(),
    "other": b["sha256"],
    "length": a["length"],
}))
`;
    const result = run("python3", ["-c", snippet, FEATURE_SCRIPTS], { env: { PYTHONPATH: mitmproxyStub() } });
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout) as Record<string, unknown>;
    // Both bodies are cut at the same place, so only the digest tells them apart.
    expect(out.truncated).toBe(true);
    expect(out.same_text).toBe(true);
    expect(out.sha256).toBe(out.expected);
    expect(out.sha256).not.toBe(out.other);
    expect(out.length).toBe(600001);
  });

  it("reports two bodies that differ only past the capture limit, when the capture kept the digest of the whole body", () => {
    const cut = (sha256: string) => ({ kind: "text", text: '{"model":"m","messages":[{"role":"user","content":"alpha', truncated: true, sha256, length: 600000 });
    const ref = bodyTrace("cut-digest-ref.jsonl", cut("a".repeat(64)));
    const same = bodyTrace("cut-digest-same.jsonl", cut("a".repeat(64)));
    const other = bodyTrace("cut-digest-other.jsonl", cut("b".repeat(64)));
    expect(run("python3", [COMPARE, ref, same]).status).toBe(0);
    const result = run("python3", [COMPARE, ref, other]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("body_text");
  });
});

describe("compare_traces.py with a side that has no requests", () => {
  it("exits 2 and compares nothing when either trace has no requests", () => {
    const ref = normalizedFile(requestTrace("empty-side-ref.jsonl", { json: { model: "m", messages: [{ role: "user", content: "hi" }] } }));
    const empty = join(work, "empty-side.json");
    writeFileSync(empty, JSON.stringify({ source: "empty", request_count: 0, requests: [] }), "utf-8");
    const oneSide = run("python3", [COMPARE, ref, empty]);
    expect(oneSide.status).toBe(2);
    expect(oneSide.stderr).toContain("no requests");
    expect(oneSide.stdout).not.toContain("No normalized trace differences found.");
    expect(run("python3", [COMPARE, empty, empty]).status).toBe(2);
  });
});

describe("run_tmux_capture.sh umask and pane environment", () => {
  // The tmux server inherits the umask of the process that starts it, so the script's owner-only umask must not reach it.
  function tmuxUmaskRun(name: string, extraEnv: Record<string, string>, removeEnv: string[] = []) {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of removeEnv) delete childEnv[key];
    const binDir = join(work, `${name}-bin`);
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "tmux");
    writeFileSync(fake, '#!/usr/bin/env bash\necho "$(umask) $*" >> "$TMUX_LOG"\nfor arg in "$@"; do if [ -f "$arg" ]; then cat "$arg" >> "$TMUX_LOG.env"; fi; done\nif [ "$1" = "capture-pane" ]; then echo pane; fi\n', "utf-8");
    chmodSync(fake, 0o755);
    const log = join(work, `${name}.log`);
    const result = spawnSync("bash", ["-c", 'umask 022; exec bash "$0" "$@"', TMUX_CAPTURE, join(work, name), "echo", "hi"], {
      encoding: "utf-8",
      env: {
        ...childEnv,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TMUX_LOG: log,
        REPRO_TMUX_SETTLE_SECONDS: "0",
        REPRO_TMUX_KEEP_SESSION: "",
        OMC_PROVIDER: "",
        ...extraEnv,
      },
      timeout: 60_000,
    });
    return { result, calls: readFileSync(log, "utf-8"), env: existsSync(`${log}.env`) ? readFileSync(`${log}.env`, "utf-8") : "" };
  }

  it("starts the tmux server under the caller's umask, not the owner-only one the script uses for its own files", () => {
    const { result, calls } = tmuxUmaskRun("tmux-umask", {});
    expect(result.status, result.stderr).toBe(0);
    const newSession = calls.split("\n").find((line) => line.includes("new-session")) ?? "";
    expect(newSession.split(" ")[0]).toBe("0022");
  });

  it("passes the Codex and Claude config roots and the provider credentials into the pane, not on its command line", () => {
    const { result, calls, env } = tmuxUmaskRun("tmux-state", {
      CODEX_HOME: "/work/codex-home",
      CLAUDE_CONFIG_DIR: "/work/claude-config",
      OPENAI_API_KEY: "sk-pane-test-key",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-pane-test",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(calls).not.toContain("sk-pane-test-key");
    expect(calls).not.toContain("oauth-pane-test");
    expect(env).toContain("export CLAUDE_CODE_OAUTH_TOKEN=oauth-pane-test");
    expect(env).toContain("export CODEX_HOME=/work/codex-home");
    expect(env).toContain("export CLAUDE_CONFIG_DIR=/work/claude-config");
    expect(env).toContain("export OPENAI_API_KEY=sk-pane-test-key");
    expect(env).toContain("export PATH=");
  });

  it("unsets a provider or proxy variable the caller does not have, so a tmux server started earlier cannot pass it into the pane", () => {
    const { result, env } = tmuxUmaskRun("tmux-unset", {}, ["HTTPS_PROXY"]);
    expect(result.status, result.stderr).toBe(0);
    expect(env).toContain("unset HTTPS_PROXY");
    expect(env).not.toContain("export HTTPS_PROXY=");
  });
});

describe("run_with_mitm.sh redaction of quoted header arguments", () => {
  it("keeps an api-key header, a cookie and an auth-token header out of env.txt when they are quoted arguments", async () => {
    const port = await freePort();
    const binDir = join(work, "mitm-header-bin");
    mkdirSync(binDir, { recursive: true });
    const fake = join(binDir, "mitmdump");
    writeFileSync(fake, FAKE_MITMDUMP, "utf-8");
    chmodSync(fake, 0o755);
    const home = join(work, "mitm-header-home");
    mkdirSync(home, { recursive: true });
    const outDir = join(work, "mitm-header-run");
    const result = run(
      "bash",
      [
        join(FEATURE_SCRIPTS, "run_with_mitm.sh"),
        outDir,
        "--",
        "echo",
        "x-api-key: opaque9c1d",
        "Cookie: sid=opaque9c2e",
        "--cookie=sid=opaque9c4a",
        "--cookie",
        "sid=opaque9c4b",
        "Authorization:Bearer opaque9c4c",
        "x-api-key:opaque9c4d",
        "X-Auth-Token: opaque9c3f",
      ],
      {
        env: {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          HOME: home,
          REPRO_PROXY_PORT: String(port),
          REPRO_MITM_DRAIN_SECONDS: "0",
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const envText = readFileSync(join(outDir, "env.txt"), "utf-8");
    expect(envText).not.toContain("opaque9c1d");
    expect(envText).not.toContain("opaque9c2e");
    expect(envText).not.toContain("opaque9c3f");
    expect(envText).not.toContain("opaque9c4a");
    expect(envText).not.toContain("opaque9c4b");
    expect(envText).not.toContain("opaque9c4c");
    expect(envText).not.toContain("opaque9c4d");
  }, 90_000);
});

describe("alignment-workflow.md pairing rule", () => {
  it("documents how the paired runner pairs requests, and that a key mismatch is reported on the pair", () => {
    const text = readFileSync(join(ALIGN_SKILL, "references", "alignment-workflow.md"), "utf-8");
    expect(text).toMatch(/pair/i);
    expect(text).toContain("tool names");
    expect(text).toContain("reported on the pair");
  });
});
