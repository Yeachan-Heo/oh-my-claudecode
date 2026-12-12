import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Exercise the real stdin pipe and killGroup on every host. Only the child
// sees win32 and the recording stand-in for taskkill.
const probe = `
  import children from "node:child_process";
  import { EventEmitter } from "node:events";
  import { syncBuiltinESMExports } from "node:module";

  Object.defineProperty(process, "platform", { value: "win32" });
  children.spawn = (command, args) => {
    console.log([command, ...args].join(" "));
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("exit", 0));
    return child;
  };
  syncBuiltinESMExports();
  process.argv = [process.execPath, "janitor.ts", "12345"];
  await import("./janitor.ts");
`;

function atEOF(input: string) {
  const result = spawnSync(process.execPath, [...process.execArgv, "--input-type=module", "-e", probe], {
    cwd: new URL("../", import.meta.url),
    input,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout.trim();
}

test("Windows janitor kills the worker tree on EOF without an exit notice", () => {
  assert.equal(atEOF(""), "taskkill /pid 12345 /t /f");
});

test("Windows janitor spares a potentially reused pid on EOF after exited", () => {
  assert.equal(atEOF("exited"), "");
});
