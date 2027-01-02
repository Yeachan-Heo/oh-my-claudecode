/**
 * Tests for Project Memory PreCompact Handler
 */

import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { processPreCompact, PreCompactInput } from "../pre-compact.js";
import { CustomNote, ProjectMemory } from "../types.js";
import { SCHEMA_VERSION } from "../constants.js";

vi.mock("../../rules-injector/finder.js", () => ({
  findProjectRoot: vi.fn(),
}));

vi.mock("../storage.js", () => ({
  loadProjectMemory: vi.fn(),
}));

import { findProjectRoot } from "../../rules-injector/finder.js";
import { loadProjectMemory } from "../storage.js";

const mockedFindProjectRoot = vi.mocked(findProjectRoot);
const mockedLoadProjectMemory = vi.mocked(loadProjectMemory);

const createBaseMemory = (
  overrides: Partial<ProjectMemory> = {},
): ProjectMemory => ({
  version: SCHEMA_VERSION,
  lastScanned: Date.now(),
  projectRoot: "/test",
  techStack: {
    languages: [],
    frameworks: [],
    packageManager: null,
    runtime: null,
  },
  build: {
    buildCommand: null,
    testCommand: null,
    lintCommand: null,
    devCommand: null,
    scripts: {},
  },
  conventions: {
    namingStyle: null,
    importStyle: null,
    testPattern: null,
    fileOrganization: null,
  },
  structure: {
    isMonorepo: false,
    workspaces: [],
    mainDirectories: [],
    gitBranches: null,
  },
  customNotes: [],
  directoryMap: {},
  hotPaths: [],
  userDirectives: [],
  ...overrides,
});

const baseInput: PreCompactInput = {
  session_id: "test-session",
  transcript_path: "/tmp/transcript",
  cwd: "/test",
  permission_mode: "default",
  hook_event_name: "PreCompact",
  trigger: "auto",
};

describe("Project Memory PreCompact Handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should treat customNotes as critical info and inject system message", async () => {
    mockedFindProjectRoot.mockReturnValue("/test");
    mockedLoadProjectMemory.mockResolvedValue(
      createBaseMemory({
        techStack: {
          languages: [
            {
              name: "TypeScript",
              version: null,
              confidence: "high",
              markers: ["tsconfig.json"],
            },
          ],
          frameworks: [],
          packageManager: "pnpm",
          runtime: null,
        },
        build: {
          buildCommand: "pnpm build",
          testCommand: "pnpm test",
          lintCommand: null,
          devCommand: null,
          scripts: {},
        },
        customNotes: [
          {
            timestamp: Date.now(),
            source: "learned",
            category: "env",
            content: "Requires NODE_ENV",
          },
        ],
        userDirectives: [
          {
            timestamp: Date.now(),
            directive: "Stay in scope",
            context: "",
            source: "explicit",
            priority: "high",
          },
        ],
      }),
    );

    const result = await processPreCompact(baseInput);

    expect(result.continue).toBe(true);
    expect(result.systemMessage).toBeDefined();
    expect(result.systemMessage).toContain("Project Memory");
    expect(result.systemMessage).toContain("[Project Environment]");
    expect(result.systemMessage).toContain("[Directives]");
    expect(result.systemMessage).toContain("[Recent Learnings]");
  });

  it("should not inject when the only directive has expired", async () => {
    mockedFindProjectRoot.mockReturnValue("/test");
    mockedLoadProjectMemory.mockResolvedValue(
      createBaseMemory({
        userDirectives: [
          {
            timestamp: Date.now() - 60_000,
            directive: "Old rule",
            context: "",
            source: "explicit",
            priority: "high",
            expiresAt: Date.now() - 1,
          },
        ],
      }),
    );

    const result = await processPreCompact(baseInput);

    expect(result.continue).toBe(true);
    expect(result.systemMessage).toBeUndefined();
  });

  it("should not inject when memory has no critical info", async () => {
    mockedFindProjectRoot.mockReturnValue("/test");
    mockedLoadProjectMemory.mockResolvedValue(createBaseMemory());

    const result = await processPreCompact(baseInput);

    expect(result.continue).toBe(true);
    expect(result.systemMessage).toBeUndefined();
  });
});

describe("Project Memory PreCompact Handler with moved notes", () => {
  const MOVED_TEXT = "Moved note text";
  const KEPT_TEXT = "Kept note text";
  let savedMemorySwitch: string | undefined;
  let memoryDir: string;

  const movedNote = (): CustomNote => ({
    timestamp: Date.now(),
    source: "learned",
    category: "env",
    content: MOVED_TEXT,
    moved: {
      page: "env.md",
      sha256: createHash("sha256").update(MOVED_TEXT).digest("hex"),
    },
  });

  const keptNote = (): CustomNote => ({
    timestamp: Date.now(),
    source: "learned",
    category: "env",
    content: KEPT_TEXT,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    savedMemorySwitch = process.env.OMC_MEMORY;
    mockedFindProjectRoot.mockReturnValue("/test");
    // A real directory outside git: under OMC_MEMORY=1 the hook resolves it as a project of its own.
    memoryDir = realpathSync.native(mkdtempSync(join(tmpdir(), "precompact-moved-")));
  });

  afterEach(() => {
    if (savedMemorySwitch === undefined) delete process.env.OMC_MEMORY;
    else process.env.OMC_MEMORY = savedMemorySwitch;
    rmSync(memoryDir, { recursive: true, force: true });
  });

  it("leaves a moved note out of the message under OMC_MEMORY=1, as at session start", async () => {
    process.env.OMC_MEMORY = "1";
    mockedLoadProjectMemory.mockResolvedValue(
      createBaseMemory({ customNotes: [movedNote()] }),
    );

    const result = await processPreCompact({ ...baseInput, cwd: memoryDir });

    expect(mockedLoadProjectMemory).toHaveBeenCalledWith(memoryDir);
    expect(result.continue).toBe(true);
    expect(result.systemMessage).toBeUndefined();
  });

  it("keeps the other notes and leaves the moved one out under OMC_MEMORY=1", async () => {
    process.env.OMC_MEMORY = "1";
    mockedLoadProjectMemory.mockResolvedValue(
      createBaseMemory({ customNotes: [movedNote(), keptNote()] }),
    );

    const result = await processPreCompact({ ...baseInput, cwd: memoryDir });

    expect(result.systemMessage).toContain(KEPT_TEXT);
    expect(result.systemMessage).not.toContain(MOVED_TEXT);
  });

  it("keeps the moved note in the message without the memory switch", async () => {
    delete process.env.OMC_MEMORY;
    mockedLoadProjectMemory.mockResolvedValue(
      createBaseMemory({ customNotes: [movedNote()] }),
    );

    const result = await processPreCompact(baseInput);

    expect(result.systemMessage).toContain(MOVED_TEXT);
  });
});
