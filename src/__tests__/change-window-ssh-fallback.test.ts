import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error the script module has no type declarations
import { shellQuote } from "../../scripts/lib/change-window.mjs";

const TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "change-window-hooks", "ssh.sh");
const RUN_TIMEOUT_MS = 10_000;

// Fills the template the way writeWrapper does in scripts/lib/change-window.mjs.
function render(values: Record<string, string>): string {
  let body = readFileSync(TEMPLATE, "utf8");
  for (const [key, value] of Object.entries(values)) body = body.replaceAll(`@${key}@`, shellQuote(value));
  return body;
}

describe.skipIf(process.platform === "win32")("change window SSH wrapper without Node.js or the hook entry", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-ssh-fallback-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("passes a fetch to the previous ssh command, refuses a push with the way out, and never runs itself again", () => {
    const missingNode = join(dir, "missing-node");
    const missingEntry = join(dir, "missing-entry.mjs");
    const previous = join(dir, "previous-ssh");
    writeFileSync(previous, '#!/bin/sh\necho "previous $*"\n');
    chmodSync(previous, 0o755);
    const wrapper = join(dir, "ssh");
    writeFileSync(wrapper, render({ NODE: missingNode, ENTRY: missingEntry, COMMAND: `"${previous}" "$@"` }));
    chmodSync(wrapper, 0o755);

    const fetch = spawnSync("sh", [wrapper, "host", "git-upload-pack 'repo.git'"], { encoding: "utf8", timeout: RUN_TIMEOUT_MS });
    expect(fetch.status).toBe(0);
    expect(fetch.stdout).toContain("previous host git-upload-pack 'repo.git'");

    const push = spawnSync("sh", [wrapper, "host", "git-receive-pack 'repo.git'"], { encoding: "utf8", timeout: RUN_TIMEOUT_MS });
    expect(push.status).toBe(1);
    expect(push.stderr).toContain("omc change-window uninstall");
    expect(push.stdout).not.toContain("previous");

    // A previous command that names the wrapper through GIT_SSH must stop at the second run, not loop.
    const looping = join(dir, "looping-ssh");
    writeFileSync(looping, render({ NODE: missingNode, ENTRY: missingEntry, COMMAND: '"${GIT_SSH:-ssh}" "$@"' }));
    chmodSync(looping, 0o755);
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_SSH: looping };
    delete env.OMC_CHANGE_WINDOW_SSH_FALLBACK;
    const loop = spawnSync("sh", [looping, "host", "git-upload-pack 'repo.git'"], { encoding: "utf8", timeout: RUN_TIMEOUT_MS, env });
    expect(loop.status).toBe(1);
    expect(loop.stderr).toContain("would run itself");
  });
});
