import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRunDirHandle } from "../../runtime/run-dir.js";
import {
  linkOperationFileExclusively,
  readOperationFileNoFollow,
  withContainedOperations,
  writeOperationFileAtomically,
} from "../../runtime/safe-fs.js";

// The first write of a test that sets `next` stores only half of its bytes and reports that count, as a full disk
// or an interrupted call can. Later writes are passed through unchanged.
const shortWrites = vi.hoisted(() => ({ next: false }));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    writeSync: (fd: number, buffer: Buffer, offset?: number, length?: number, position?: number | null) => {
      const start = offset ?? 0;
      const count = length ?? buffer.length - start;
      const limit = shortWrites.next && count > 1 ? Math.ceil(count / 2) : count;
      shortWrites.next = false;
      return actual.writeSync(fd, buffer, start, limit, position ?? null);
    },
  };
});

describe("contained artifact writes keep every byte after a short write", () => {
  const roots: string[] = [];

  afterEach(() => {
    shortWrites.next = false;
    while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true });
  });

  function runDir() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "omc-safe-fs-short-write-"));
    roots.push(root);
    return resolveRunDirHandle(root, "run-short-write");
  }

  it("writeOperationFileAtomically publishes the whole payload when the first write is short", () => {
    const payload = `${"x".repeat(4096)}tail`;

    withContainedOperations(runDir(), (operations) => {
      shortWrites.next = true;
      writeOperationFileAtomically(operations, "artifact.txt", payload);

      expect(readOperationFileNoFollow(operations, "artifact.txt")).toBe(payload);
    });
  });

  it("linkOperationFileExclusively publishes the whole payload when the first write is short", () => {
    const payload = `${"y".repeat(4096)}tail`;

    withContainedOperations(runDir(), (operations) => {
      shortWrites.next = true;
      linkOperationFileExclusively(operations, "linked.txt", payload);

      expect(readOperationFileNoFollow(operations, "linked.txt")).toBe(payload);
    });
  });
});
