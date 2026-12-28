import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("child_process", () => ({
  execFileSync: vi.fn(),
}));

import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  clearWorktreeCache,
  findGitMetadataDir,
  getGitTopLevel,
  getWorktreeRoot,
  probeGitTopLevel,
} from "../worktree-paths.js";

const mockedExecFileSync = vi.mocked(execFileSync);
const SUPERPROJECT_FLAG = "--show-superproject-working-tree";

function gitArgsOfCalls(): string[][] {
  return mockedExecFileSync.mock.calls.map((call) => call[1] as string[]);
}

// The cases below need a temp directory with no repository above it.
const tempBase = realpathSync(tmpdir());
const tempIsOutsideAnyRepository = findGitMetadataDir(tempBase) === null;

describe.skipIf(!tempIsOutsideAnyRepository)(
  "git probes are skipped when no .git entry can answer them",
  () => {
    let root: string;
    let savedGitDir: string | undefined;
    let savedGitWorkTree: string | undefined;

    beforeEach(() => {
      root = realpathSync(mkdtempSync(join(tempBase, "omc-no-git-metadata-")));
      savedGitDir = process.env.GIT_DIR;
      savedGitWorkTree = process.env.GIT_WORK_TREE;
      delete process.env.GIT_DIR;
      delete process.env.GIT_WORK_TREE;
      clearWorktreeCache();
      mockedExecFileSync.mockReset();
    });

    afterEach(() => {
      if (savedGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = savedGitDir;
      if (savedGitWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = savedGitWorkTree;
      clearWorktreeCache();
      rmSync(root, { recursive: true, force: true });
    });

    it("starts no git process for a directory outside any repository", () => {
      expect(getWorktreeRoot(root)).toBeNull();
      expect(getGitTopLevel(root)).toBeNull();
      expect(mockedExecFileSync).not.toHaveBeenCalled();
    });

    it("finds a repository created after a lookup outside any repository", () => {
      expect(getWorktreeRoot(root)).toBeNull();

      mkdirSync(join(root, ".git"));
      mockedExecFileSync.mockImplementation(() => `${root}\n`);

      expect(getWorktreeRoot(root)).toBe(root);
    });

    it("finds the repository behind a symlink that lies outside it", () => {
      const repo = join(root, "repo");
      const link = join(root, "link");
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(join(repo, "sub"));
      symlinkSync(join(repo, "sub"), link, "junction");
      mockedExecFileSync.mockImplementation(() => `${repo}\n`);

      expect(getGitTopLevel(link)).toBe(repo);
    });

    it("still fails closed outside any repository when git cannot run", () => {
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("spawn git ENOENT"), {
          code: "ENOENT",
          syscall: "spawn git",
          path: "git",
        });
      });

      expect(probeGitTopLevel(root)).toEqual({ status: "git_missing" });
      expect(mockedExecFileSync).toHaveBeenCalledTimes(1);
    });

    it("still runs the superproject probe when GIT_DIR names the repository", () => {
      process.env.GIT_DIR = join(root, "elsewhere.git");
      mockedExecFileSync.mockImplementation(() => {
        throw Object.assign(new Error("not a repository"), {
          status: 128,
          stderr: "fatal: not a git repository: 'elsewhere.git'",
        });
      });

      expect(getWorktreeRoot(root)).toBeNull();
      expect(gitArgsOfCalls().some((args) => args.includes(SUPERPROJECT_FLAG))).toBe(true);
    });

    it("skips the superproject probe for a repository with no repository above it", () => {
      const repo = join(root, "repo");
      mkdirSync(join(repo, ".git"), { recursive: true });
      mockedExecFileSync.mockImplementation(() => `${repo}\n`);

      expect(getWorktreeRoot(repo)).toBe(repo);
      const calls = gitArgsOfCalls();
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.some((args) => args.includes(SUPERPROJECT_FLAG))).toBe(false);
    });

    it("keeps the superproject probe when a repository encloses the toplevel", () => {
      const outer = join(root, "outer");
      const inner = join(outer, "inner");
      mkdirSync(join(outer, ".git"), { recursive: true });
      mkdirSync(join(inner, ".git"), { recursive: true });
      mockedExecFileSync.mockImplementation((_command, args, options) => {
        if ((args as string[]).includes(SUPERPROJECT_FLAG)) {
          return options?.cwd === inner ? `${outer}\n` : "\n";
        }
        return `${String(options?.cwd)}\n`;
      });

      expect(getWorktreeRoot(inner)).toBe(outer);
      expect(gitArgsOfCalls().some((args) => args.includes(SUPERPROJECT_FLAG))).toBe(true);
    });
  },
);
