import { closeSync, constants, fstatSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSync } from "node:fs";
import { getNativeContainedFs } from "../../runtime/native-contained-fs.js";

describe.runIf(process.platform === "darwin")("real Darwin directory-relative backend", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  function root() {
    const value = realpathSync(mkdtempSync(join(tmpdir(), "omc-native-fs-")));
    roots.push(value);
    return value;
  }

  it("keeps all operations anchored after the directory pathname is replaced", () => {
    const base = root();
    const run = join(base, "run");
    const original = join(base, "original");
    const outside = join(base, "outside");
    mkdirSync(run); mkdirSync(outside);
    writeFileSync(join(outside, "sentinel"), "unchanged");
    const fd = openSync(run, constants.O_RDONLY | constants.O_DIRECTORY);
    const api = getNativeContainedFs();
    try {
      renameSync(run, original);
      symlinkSync(outside, run);
      api.mkdirAt(fd, "child", 0o700);
      const file = api.openAt(fd, "artifact", constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
      try {
        writeFileSync(file, "contained");
        expect(api.statAt(fd, "artifact").ino).toBe(fstatSync(file).ino);
      } finally { closeSync(file); }
      api.renameAt(fd, "artifact", "renamed");
      api.linkAt(fd, "renamed", "backup");
      expect(api.statAt(fd, "backup").nlink).toBe(2);
      expect(() => api.linkAt(fd, "renamed", "backup")).toThrow(expect.objectContaining({ code: "EEXIST" }));
      const entries = ["backup", "child", "renamed"];
      expect(api.readDir(fd).sort()).toEqual(entries);
      expect(api.readDir(fd).sort()).toEqual(entries);
      expect(api.realpathFd(fd)).toBe(original);
      expect(readFileSync(join(original, "renamed"), "utf8")).toBe("contained");
      api.unlinkAt(fd, "backup"); api.unlinkAt(fd, "renamed");
      expect(api.readDir(fd)).toEqual(["child"]);
      expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("unchanged");
      const outsideFd = openSync(outside, constants.O_RDONLY | constants.O_DIRECTORY);
      try { expect(api.readDir(outsideFd)).toEqual(["sentinel"]); } finally { closeSync(outsideFd); }
    } finally { closeSync(fd); }
  });

  it("enforces no-follow and reports missing paths with Node errno codes", () => {
    const base = root();
    const fd = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY);
    const api = getNativeContainedFs();
    try {
      writeFileSync(join(base, "target"), "unchanged");
      symlinkSync("target", join(base, "symlink"));
      linkSync(join(base, "target"), join(base, "hardlink"));
      expect(() => api.openAt(fd, "symlink", constants.O_WRONLY | constants.O_TRUNC, 0o600)).toThrow(expect.objectContaining({ code: "ELOOP" }));
      expect(api.statAt(fd, "symlink").mode & constants.S_IFMT).toBe(constants.S_IFLNK);
      expect(api.statAt(fd, "hardlink").nlink).toBe(2);
      expect(() => api.statAt(fd, "absent")).toThrow(expect.objectContaining({ code: "ENOENT" }));
      expect(readFileSync(join(base, "target"), "utf8")).toBe("unchanged");
    } finally { closeSync(fd); }
  });

  it.each(["", ".", "..", "../escape", "/absolute", "nested/name", "nested\\name", "nul\0suffix"])("rejects unsafe native basename %j before a syscall", (name) => {
    const base = root();
    const fd = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY);
    const api = getNativeContainedFs();
    try {
      for (const operation of [
        () => api.openAt(fd, name, constants.O_CREAT | constants.O_WRONLY, 0o600),
        () => api.mkdirAt(fd, name, 0o700),
        () => api.statAt(fd, name),
        () => api.unlinkAt(fd, name),
        () => api.renameAt(fd, "source", name),
        () => api.linkAt(fd, "source", name),
      ]) expect(operation).toThrow();
      expect(api.readDir(fd)).toEqual([]);
    } finally { closeSync(fd); }
  });

  it("returns a precise process birth time and rejects non-integral or overflowing pids", () => {
    const api = getNativeContainedFs();
    const started = api.processStartTime(process.pid);
    expect(started).not.toBeNull();
    expect(Number.isSafeInteger(started?.seconds)).toBe(true);
    expect(started?.seconds).toBeGreaterThan(0);
    expect(Number.isSafeInteger(started?.microseconds)).toBe(true);
    expect(started?.microseconds).toBeGreaterThanOrEqual(0);
    expect(started?.microseconds).toBeLessThan(1_000_000);
    expect(api.processStartTime(2_147_483_647)).toBeNull();
    expect(() => api.processStartTime(1.5)).toThrow();
    expect(() => api.processStartTime(Number.MAX_SAFE_INTEGER)).toThrow();
  });

  it("returns the session of a process, also of one in another session", async () => {
    const api = getNativeContainedFs();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    try {
      expect(api.processSession(child.pid!)).toBe(child.pid);
      expect(api.processSession(process.pid)).not.toBe(child.pid);
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    expect(api.processSession(child.pid!)).toBeNull();
    expect(() => api.processSession(1.5)).toThrow();
  });

  it("returns the environment of this process and a child, and null once the process is gone", async () => {
    const api = getNativeContainedFs();
    const own = api.processEnvironment(process.pid);
    expect(Array.isArray(own)).toBe(true);
    expect(own).not.toBe("unavailable");
    if (process.env.PATH !== undefined) expect(own).toContain(`PATH=${process.env.PATH}`);
    const child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], {
      env: { ...process.env, OMC_NATIVE_ENVIRONMENT_TEST: "child-value" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await once(child.stdout!, "data");
      const entries = api.processEnvironment(child.pid!);
      expect(entries).not.toBeNull();
      expect(entries).not.toBe("unavailable");
      if (!Array.isArray(entries)) throw new Error("expected environment entries");
      expect(entries).toContain("OMC_NATIVE_ENVIRONMENT_TEST=child-value");
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    expect(api.processEnvironment(child.pid!)).toBeNull();
    expect(api.processEnvironment(2_147_483_647)).toBeNull();
    expect(() => api.processEnvironment(1.5)).toThrow();
  });

  it("returns the working directory of this process and a child, and null once the process is gone", async () => {
    const api = getNativeContainedFs();
    const base = root();
    expect(api.processCwd(process.pid)).toBe(realpathSync(process.cwd()));
    const child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], {
      cwd: base, stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await once(child.stdout!, "data");
      expect(api.processCwd(child.pid!)).toBe(base);
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    expect(api.processCwd(child.pid!)).toBeNull();
    expect(api.processCwd(2_147_483_647)).toBeNull();
    expect(() => api.processCwd(1.5)).toThrow();
  });
});
