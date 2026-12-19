/**
 * Regression tests: a stale rescan must not overwrite concurrent locked writes.
 *
 * registerProjectMemoryContext and rescanProjectEnvironment both rescan project
 * memory. Detection is slow, so a locked writer (addCustomNote,
 * learnFromToolOutput) can persist user data between the rescan's initial read
 * and its save. These tests gate the detector to reproduce that window
 * deterministically and assert the concurrent user data survives the rescan.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { contextCollector } from "../../../features/context-injector/collector.js";
import { loadProjectMemory, saveProjectMemory } from "../storage.js";
import { addCustomNote } from "../learner.js";
import { withProjectMemoryLock } from "../storage.js";
import { CACHE_EXPIRY_MS } from "../constants.js";
import type { ProjectMemory } from "../types.js";

// Controllable detector stub. Detection blocks until the test releases it,
// reproducing the window between the rescan's initial read and its save.
const detectorGate = vi.hoisted(() => {
  const state: {
    detected: ProjectMemory | null;
    entered: (() => void) | null;
    release: (() => void) | null;
  } = { detected: null, entered: null, release: null };
  return state;
});

vi.mock("../detector.js", () => ({
  detectProjectEnvironment: vi.fn(async () => {
    detectorGate.entered?.();
    await new Promise<void>((resolve) => {
      detectorGate.release = resolve;
    });
    return detectorGate.detected;
  }),
}));

// Runs once before the next loadProjectMemory call, so a test can move time past a
// deadline between the locked reload starting and its read.
const loadGate = vi.hoisted(() => ({
  beforeLoad: null as (() => Promise<void>) | null,
}));

vi.mock("../storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../storage.js")>();
  return {
    ...actual,
    loadProjectMemory: vi.fn(async (projectRoot: string) => {
      const beforeLoad = loadGate.beforeLoad;
      loadGate.beforeLoad = null;
      await beforeLoad?.();
      return actual.loadProjectMemory(projectRoot);
    }),
  };
});

const {
  registerProjectMemoryContext,
  clearProjectMemorySession,
  rescanProjectEnvironment,
} = await import("../index.js");

function makeMemory(projectRoot: string, overrides: Partial<ProjectMemory> = {}): ProjectMemory {
  return {
    version: "1.0.0",
    lastScanned: Date.now(),
    projectRoot,
    techStack: {
      languages: [
        { name: "TypeScript", version: null, confidence: "high", markers: ["tsconfig.json"] },
      ],
      frameworks: [],
      packageManager: "npm",
      runtime: null,
    },
    build: {
      buildCommand: "npm run build",
      testCommand: "npm test",
      lintCommand: "npm run lint",
      devCommand: null,
      scripts: { build: "tsc", test: "vitest" },
    },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
    ...overrides,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Resolves with the promise's value, or "timed out" if it has not settled within ms.
function within<T>(promise: Promise<T>, ms: number): Promise<T | "timed out"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timed out">((resolve) => {
    timer = setTimeout(() => resolve("timed out"), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("Project Memory rescan concurrency", () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    delete process.env.OMC_STATE_DIR;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "rescan-concurrency-"));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;

    await fs.writeFile(
      path.join(tempDir, "package.json"),
      JSON.stringify({ name: "rescan-race-app", scripts: { build: "tsc", test: "vitest" } }, null, 2),
    );
    await fs.writeFile(path.join(tempDir, "tsconfig.json"), "{}");

    detectorGate.detected = null;
    detectorGate.entered = null;
    detectorGate.release = null;
  });

  afterEach(async () => {
    delete process.env.OMC_STATE_DIR;
    contextCollector.clear("rescan-race-1");
    contextCollector.clear("rescan-race-2");
    clearProjectMemorySession("rescan-race-1");
    clearProjectMemorySession("rescan-race-2");
    await fs.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  it("registerProjectMemoryContext keeps a note written while a stale rescan is detecting", async () => {
    const sessionId = "rescan-race-1";
    const noteContent = "note written while the stale rescan is detecting";

    // Seed a memory old enough to trigger a rescan.
    await saveProjectMemory(
      tempDir,
      makeMemory(tempDir, { lastScanned: Date.now() - CACHE_EXPIRY_MS - 60_000 }),
    );

    const detectionEntered = new Promise<void>((resolve) => {
      detectorGate.entered = resolve;
    });
    detectorGate.detected = makeMemory(tempDir, {
      build: {
        buildCommand: "pnpm build:detected",
        testCommand: "pnpm test:detected",
        lintCommand: null,
        devCommand: null,
        scripts: { build: "detected" },
      },
    });

    const registered = registerProjectMemoryContext(sessionId, tempDir);
    await detectionEntered;

    // While detection is pending, a locked writer persists a user note.
    await addCustomNote(tempDir, "test", noteContent);
    const midFlight = await loadProjectMemory(tempDir);
    expect(
      midFlight?.customNotes.some((note) => note.content === noteContent),
    ).toBe(true);

    detectorGate.release?.();
    await registered;

    const final = await loadProjectMemory(tempDir);
    // The rescan really happened: detected schema fields were applied.
    expect(final?.build.buildCommand).toBe("pnpm build:detected");
    // The concurrent note must survive the rescan save.
    expect(final?.customNotes.some((note) => note.content === noteContent)).toBe(true);
  });

  it("rescanProjectEnvironment keeps a note written while the rescan is detecting", async () => {
    const noteContent = "note written while the manual rescan is detecting";

    await saveProjectMemory(
      tempDir,
      makeMemory(tempDir, { lastScanned: Date.now() - CACHE_EXPIRY_MS - 60_000 }),
    );

    const detectionEntered = new Promise<void>((resolve) => {
      detectorGate.entered = resolve;
    });
    detectorGate.detected = makeMemory(tempDir, {
      techStack: {
        languages: [],
        frameworks: [],
        packageManager: "pnpm",
        runtime: null,
      },
    });

    const rescan = rescanProjectEnvironment(tempDir);
    await detectionEntered;

    await addCustomNote(tempDir, "test", noteContent);
    const midFlight = await loadProjectMemory(tempDir);
    expect(
      midFlight?.customNotes.some((note) => note.content === noteContent),
    ).toBe(true);

    detectorGate.release?.();
    await rescan;

    const final = await loadProjectMemory(tempDir);
    // The rescan really happened: detected schema fields were applied.
    expect(final?.techStack.packageManager).toBe("pnpm");
    expect(final?.customNotes.some((note) => note.content === noteContent)).toBe(true);
  });

  it("keeps a user directive written while a stale rescan is detecting", async () => {
    const sessionId = "rescan-race-2";
    const directiveText = "always use pnpm to run tests";

    await saveProjectMemory(
      tempDir,
      makeMemory(tempDir, { lastScanned: Date.now() - CACHE_EXPIRY_MS - 60_000 }),
    );

    const detectionEntered = new Promise<void>((resolve) => {
      detectorGate.entered = resolve;
    });
    detectorGate.detected = makeMemory(tempDir);

    const registered = registerProjectMemoryContext(sessionId, tempDir);
    await detectionEntered;

    // learnFromToolOutput is the other locked writer; it records user
    // directives from the user message.
    await import("../learner.js").then((learner) =>
      learner.learnFromToolOutput("Read", { file_path: path.join(tempDir, "package.json") }, "", tempDir, directiveText),
    );
    const midFlight = await loadProjectMemory(tempDir);
    expect(
      midFlight?.userDirectives.some((directive) => directive.context === directiveText),
    ).toBe(true);

    detectorGate.release?.();
    await registered;

    const final = await loadProjectMemory(tempDir);
    expect(
      final?.userDirectives.some((directive) => directive.context === directiveText),
    ).toBe(true);
  });

  it("rescan waits for a writer holding the lock when merge starts", async () => {
    const noteContent = "note written while holding the lock during rescan";

    await saveProjectMemory(
      tempDir,
      makeMemory(tempDir, { lastScanned: Date.now() - CACHE_EXPIRY_MS - 60_000 }),
    );

    const detectionEntered = new Promise<void>((resolve) => {
      detectorGate.entered = resolve;
    });
    let releaseWriter: (() => void) | undefined;
    const writerLocked = new Promise<void>((resolve) => {
      releaseWriter = () => resolve();
    });

    detectorGate.detected = makeMemory(tempDir, {
      build: {
        buildCommand: "pnpm build:rescan-waits",
        testCommand: "pnpm test:rescan-waits",
        lintCommand: null,
        devCommand: null,
        scripts: { build: "rescan-waits" },
      },
    });

    const rescan = rescanProjectEnvironment(tempDir);
    await detectionEntered;

    // Start a writer that will hold the lock across the detection finish.
    // This reproduces the case where a locked writer is active when the rescan
    // merge phase tries to acquire the lock.
    const writerTask = withProjectMemoryLock(tempDir, async () => {
      // Signal that we have entered the lock.
      // At this point, the rescan is waiting for the lock.
      const existing = await loadProjectMemory(tempDir);
      await saveProjectMemory(tempDir, {
        ...existing!,
        customNotes: [...(existing?.customNotes ?? []), { timestamp: Date.now(), source: "manual", category: "test", content: noteContent }],
      });
      // Hold the lock until told to release.
      await writerLocked;
    });

    // Let both the writer and detector start.
    await new Promise((r) => setTimeout(r, 50));

    // Release detection so the rescan attempts to merge.
    // The rescan will wait for the writer lock before merging.
    detectorGate.release?.();
    await new Promise((r) => setTimeout(r, 50));

    // Release the writer lock.
    releaseWriter?.()

    // Both tasks should complete: writer finishes, rescan acquires lock and merges.
    await writerTask;
    await rescan;

    const final = await loadProjectMemory(tempDir);
    // The rescan really happened: detected schema was applied.
    expect(final?.build.buildCommand).toBe("pnpm build:rescan-waits");
    // The concurrent write inside the lock must survive the rescan merge.
    expect(
      final?.customNotes.some((note) => note.content === noteContent),
    ).toBe(true);
  });

  it("registerProjectMemoryContext neither saves nor waits on the lock when the deadline expires during detection", async () => {
    const sessionId = "rescan-race-1";
    const seeded = makeMemory(tempDir, { lastScanned: Date.now() - CACHE_EXPIRY_MS - 60_000 });
    await saveProjectMemory(tempDir, seeded);

    const deadline = Date.now() + 1_000;
    detectorGate.detected = makeMemory(tempDir, {
      build: {
        buildCommand: "pnpm build:late",
        testCommand: "pnpm test:late",
        lintCommand: null,
        devCommand: null,
        scripts: { build: "late" },
      },
    });

    // Hold the memory lock for the whole call. A registration that reached the lock
    // after the deadline would block on it and miss the timeout below.
    let lockEntered!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      lockEntered = resolve;
    });
    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const holder = withProjectMemoryLock(tempDir, async () => {
      lockEntered();
      await lockReleased;
    });
    await lockAcquired;

    const detectionEntered = new Promise<void>((resolve) => {
      detectorGate.entered = resolve;
    });
    const registered = registerProjectMemoryContext(sessionId, tempDir, deadline);
    await detectionEntered;

    await sleep(deadline - Date.now() + 20);
    detectorGate.release?.();

    const outcome = await within(registered, 500);
    releaseLock();
    await holder;
    expect(outcome).toBe(false);
    expect(await registered).toBe(false);

    expect(await loadProjectMemory(tempDir)).toEqual(seeded);
    expect(await within(withProjectMemoryLock(tempDir, () => "lock taken"), 1_000)).toBe("lock taken");
  });

  it("registerProjectMemoryContext does not save and releases the lock when the deadline expires during the locked reload", async () => {
    const sessionId = "rescan-race-2";
    const seeded = makeMemory(tempDir, { lastScanned: Date.now() - CACHE_EXPIRY_MS - 60_000 });
    await saveProjectMemory(tempDir, seeded);

    const deadline = Date.now() + 1_000;
    detectorGate.detected = makeMemory(tempDir, {
      build: {
        buildCommand: "pnpm build:late",
        testCommand: "pnpm test:late",
        lintCommand: null,
        devCommand: null,
        scripts: { build: "late" },
      },
    });

    const detectionEntered = new Promise<void>((resolve) => {
      detectorGate.entered = resolve;
    });
    const registered = registerProjectMemoryContext(sessionId, tempDir, deadline);
    await detectionEntered;

    // The next load is the locked reload's read. Let the deadline pass before it runs.
    loadGate.beforeLoad = () => sleep(deadline - Date.now() + 20);
    detectorGate.release?.();

    expect(await within(registered, 5_000)).toBe(false);

    expect(await loadProjectMemory(tempDir)).toEqual(seeded);
    expect(await within(withProjectMemoryLock(tempDir, () => "lock taken"), 1_000)).toBe("lock taken");
  });
});
