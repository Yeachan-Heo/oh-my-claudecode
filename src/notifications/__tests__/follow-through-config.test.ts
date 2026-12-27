import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

// The config file is read from CLAUDE_CONFIG_DIR when the config module loads, so the directory is set before the import.
const dir = vi.hoisted(() => {
  const root = `${process.env.TMPDIR ?? "/tmp"}/omc-follow-config-${process.pid}`;
  process.env.CLAUDE_CONFIG_DIR = root;
  return root;
});

import { getFollowThroughConfig } from "../config.js";

function writeFollowThrough(followThrough: unknown): void {
  writeFileSync(join(dir, ".omc-config.json"), JSON.stringify({ notifications: { followThrough } }));
}

beforeAll(() => {
  mkdirSync(dir, { recursive: true });
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  rmSync(join(dir, ".omc-config.json"), { force: true });
});

describe("getFollowThroughConfig", () => {
  it("reads a numeric ownerId as the platform id string, as the sources are", () => {
    writeFollowThrough({ ownerId: 42, sources: ["tg:1"] });
    expect(getFollowThroughConfig()).toEqual({ ownerId: "42", sources: ["tg:1"] });
  });

  it("still refuses an empty ownerId and a numeric one that is not a whole id", () => {
    writeFollowThrough({ ownerId: "  ", sources: [] });
    expect(() => getFollowThroughConfig()).toThrow("ownerId");
    writeFollowThrough({ ownerId: 1.5, sources: [] });
    expect(() => getFollowThroughConfig()).toThrow("ownerId");
  });
});
