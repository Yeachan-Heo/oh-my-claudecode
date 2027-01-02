import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  PLUGIN_JSON_PATH,
  listSourceControlledPackageFiles,
  readMcpServersFromPath,
  readPluginMcpServers,
  referencesRootMcpConfig,
  referencesStandardHooksManifest,
  type McpServerConfig,
  type PluginJson,
} from "./npm-package-surface-helpers.js";
// @ts-expect-error The shipping transaction is an ESM maintainer script without declarations.
import { PHONE_PAYLOADS, collectPluginRuntimeClosure } from "../../scripts/plugin-shipping-surface.mjs";

const PACKAGE_ROOT = process.cwd();
const PACKAGE_JSON_PATH = join(PACKAGE_ROOT, "package.json");

type PackageJson = {
  bin?: Record<string, string>;
  name?: string;
  version?: string;
  devDependencies?: Record<string, string>;
};

type PackedPackage = {
  extractedPackageRoot: string;
  files: Set<string>;
  packageJson: PackageJson;
  pluginJson: PluginJson;
  mcpServers: Record<string, McpServerConfig>;
  startedWithoutGeneratedBundles: boolean;
};

type PluginShippingSurface = {
  requiredPaths: string[];
};

const CLI_BIN_TARGET = "bin/oh-my-claudecode.js";
const SUPPORTED_CLI_ALIASES = ["oh-my-claudecode", "omc"] as const;
const GENERATED_RUNTIME_ENTRYPOINTS = new Set([
  "bridge/channel-mcp.cjs",
  "bridge/claude-md-coordinator.cjs",
  "bridge/cli.cjs",
  "bridge/mcp-server.cjs",
  "bridge/mcp-shared.cjs",
  "bridge/runtime-cli.cjs",
  "bridge/team-mcp.cjs",
  "dist/hooks/skill-bridge.cjs",
]);
let packedPackageCache: PackedPackage | null = null;
let packedPackageError: unknown = null;
let packedPackageInitialized = false;
let fixtureRootCache: string | null = null;
let packDirCache: string | null = null;
let packWorkspaceCache: string | null = null;
let committedSnapshotCache: string | null = null;
let tarballPathCache: string | null = null;

function readPackageJson(): PackageJson {
  return JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf-8")) as PackageJson;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function createIsolatedPackWorkspace(
  workspacePath: string,
  snapshotPath: string,
): void {
  mkdirSync(workspacePath, { recursive: true });
  mkdirSync(snapshotPath, { recursive: true });
  execFileSync(
    "git",
    ["checkout-index", "--all", `--prefix=${snapshotPath}/`],
    {
      cwd: PACKAGE_ROOT,
      stdio: "pipe",
    },
  );
  cpSync(snapshotPath, workspacePath, {
    recursive: true,
    dereference: false,
    preserveTimestamps: true,
  });
  rmSync(join(workspacePath, "dist"), { recursive: true, force: true });
  for (const relativePath of GENERATED_RUNTIME_ENTRYPOINTS) {
    rmSync(join(workspacePath, relativePath), { force: true });
  }
  symlinkSync(
    join(PACKAGE_ROOT, "node_modules"),
    join(workspacePath, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
}

function getPackedPackage(): PackedPackage {
  if (packedPackageInitialized) {
    if (packedPackageError !== null) {
      throw packedPackageError;
    }
    if (!packedPackageCache) {
      throw new Error("npm pack fixture initialized without a result");
    }
    return packedPackageCache;
  }
  packedPackageInitialized = true;

  try {
    const packageJson = readPackageJson();
    if (!packageJson.name || !packageJson.version) {
      throw new Error("package.json must define a name and version");
    }
    fixtureRootCache = mkdtempSync(join(tmpdir(), "omc-pack-fixture-"));
    packWorkspaceCache = join(fixtureRootCache, "workspace");
    committedSnapshotCache = join(fixtureRootCache, "committed");
    packDirCache = join(fixtureRootCache, "packed");
    createIsolatedPackWorkspace(packWorkspaceCache, committedSnapshotCache);
    const startedWithoutGeneratedBundles = [...GENERATED_RUNTIME_ENTRYPOINTS].every(
      (file) => !existsSync(join(packWorkspaceCache!, file)),
    );
    mkdirSync(packDirCache, { recursive: true });

    const stdout = execFileSync(
      "npm",
      ["pack", "--pack-destination", packDirCache, "--silent"],
      {
        cwd: packWorkspaceCache,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const expectedTarballName = `${packageJson.name.replace(/^@/, "").replace(/\//g, "-")}-${packageJson.version}.tgz`;
    const tarballName = [...stdout.trim().split(/\r?\n/)]
      .reverse()
      .find(line => line === expectedTarballName);
    if (tarballName === undefined) {
      throw new Error(`npm pack did not report ${expectedTarballName}`);
    }
    expect(tarballName).toBe(expectedTarballName);
    expect(basename(tarballName)).toBe(tarballName);
    expect(tarballName).not.toMatch(/[\\/]/);

    tarballPathCache = join(packDirCache, tarballName);
    const files = execFileSync("tar", ["-tzf", tarballPathCache], {
      encoding: "utf-8",
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((file) => file.replace(/^package\//, ""));

    execFileSync("tar", ["-xzf", tarballPathCache, "-C", packDirCache]);

    const extractedPackageRoot = join(packDirCache, "package");
    packedPackageCache = {
      extractedPackageRoot,
      files: new Set(files),
      packageJson: JSON.parse(
        readFileSync(join(extractedPackageRoot, "package.json"), "utf-8"),
      ) as PackageJson,
      pluginJson: JSON.parse(
        readFileSync(
          join(extractedPackageRoot, ".claude-plugin", "plugin.json"),
          "utf-8",
        ),
      ) as PluginJson,
      mcpServers: readMcpServersFromPath(
        join(extractedPackageRoot, ".mcp.json"),
      ),
      startedWithoutGeneratedBundles,
    };
    return packedPackageCache;
  } catch (error) {
    packedPackageError = error;
    throw error;
  }
}

// The fixture holds full copies of the repository (committed snapshot and pack
// workspace) plus the extracted tarball. Most `node_modules` entries are symlinks,
// which rmSync removes without following. The clean tarball install has a real
// `node_modules` directory, which rmSync removes recursively.
// Removing this many files can exceed the default 10-second hook timeout.
afterAll(() => {
  if (fixtureRootCache) {
    rmSync(fixtureRootCache, { recursive: true, force: true });
  }
}, 60_000);

// Build the single lifecycle tarball during file setup so individual assertions
// retain the repository-wide 30-second test budget. Any setup failure still
// aborts this file and is cached to prevent a second pack attempt.
const packedPackageFixture = getPackedPackage();

function expectedNpmShimNames(binName: string): string[] {
  return [binName, `${binName}.cmd`, `${binName}.ps1`];
}

describe("npm package bin surface regression", () => {
  it("publishes both long and short OMC command aliases to the same CLI entrypoint", () => {
    const packageJson = readPackageJson();

    for (const alias of SUPPORTED_CLI_ALIASES) {
      expect(packageJson.bin?.[alias]).toBe(CLI_BIN_TARGET);
    }
  });

  it("packs the CLI bin target and generated runtime entrypoints", () => {
    const packedFiles = packedPackageFixture.files;

    expect(packedFiles.has(CLI_BIN_TARGET)).toBe(true);
    for (const relativePath of GENERATED_RUNTIME_ENTRYPOINTS) {
      expect(packedFiles.has(relativePath), relativePath).toBe(true);
    }
    expect(packedFiles.has("bridge/gyoshu_bridge.py")).toBe(true);
    expect(packedFiles.has("bridge/run-mcp-server.sh")).toBe(true);
    expect(packedFiles.has("scripts/research_runner.py")).toBe(true);
  });

  it("packs no compiled tests, source maps, or statechart test corpus", () => {
    const forbidden = [...packedPackageFixture.files].filter(
      (file) =>
        file.includes("__tests__/") ||
        file.includes(".test.") ||
        file.endsWith(".map") ||
        file.startsWith("skills/statechart/scripts/test/"),
    );

    expect(forbidden).toEqual([]);
  });

  it("keeps the rebuilt plugin runtime closure as a byte-identical npm package subset", () => {
    // The committed dist tree can still contain modules removed since the last release.
    // Discover required paths after prepack, independently of the tarball file list.
    // The index can still contain last release's outputs for deleted sources.
    // Use the clean prepack build (not the tarball) as the expected dist tree.
    const snapshotDist = join(committedSnapshotCache!, "dist");
    rmSync(snapshotDist, { recursive: true, force: true });
    cpSync(join(packWorkspaceCache!, "dist"), snapshotDist, { recursive: true });
    // Enumerate generated directories after prepack, before npm's file filtering.
    const surface = collectPluginRuntimeClosure(packWorkspaceCache!, {
      trustedPackageJson: JSON.parse(
        readFileSync(join(committedSnapshotCache!, "package.json"), "utf-8"),
      ),
    }) as PluginShippingSurface;
    const extractedPackageRoot = join(packDirCache!, "package");

    for (const relativePath of surface.requiredPaths) {
      expect(packedPackageFixture.files.has(relativePath), relativePath).toBe(
        true,
      );
      const expectedRoot = relativePath.startsWith("dist/") || relativePath.startsWith("bridge/")
        ? packWorkspaceCache!
        : committedSnapshotCache!;
      expect(
        sha256(join(extractedPackageRoot, relativePath)),
        relativePath,
      ).toBe(sha256(join(expectedRoot, relativePath)));
    }
  }, 120_000);

  it("typechecks the packed team declaration closure with skipLibCheck disabled", () => {
    const consumerRoot = join(fixtureRootCache!, "type-consumer");
    const consumerModules = join(consumerRoot, "node_modules");
    const packageName = packedPackageFixture.packageJson.name!;
    mkdirSync(consumerModules, { recursive: true });
    symlinkSync(
      packedPackageFixture.extractedPackageRoot,
      join(consumerModules, packageName),
      process.platform === "win32" ? "junction" : "dir",
    );
    symlinkSync(
      join(PACKAGE_ROOT, "node_modules"),
      join(packedPackageFixture.extractedPackageRoot, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    writeFileSync(join(consumerRoot, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      join(consumerRoot, "index.ts"),
      `import { recoverDeadWorkerV2 } from ${JSON.stringify(`./node_modules/${packageName}/dist/team/index.js`)};\nvoid recoverDeadWorkerV2;\n`,
    );
    writeFileSync(join(consumerRoot, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: ["node"],
        typeRoots: [join(PACKAGE_ROOT, "node_modules", "@types")],
      },
      include: ["index.ts"],
    }));

    expect(() => execFileSync(
      process.execPath,
      [join(PACKAGE_ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(consumerRoot, "tsconfig.json")],
      { cwd: consumerRoot, stdio: "pipe" },
    )).not.toThrow();
  });

  it("typechecks the supported team export from a clean tarball install", () => {
    const consumerRoot = join(fixtureRootCache!, "clean-type-consumer");
    const sourcePackage = readPackageJson();
    const typescriptVersion = sourcePackage.devDependencies?.typescript;
    const nodeTypesVersion = sourcePackage.devDependencies?.["@types/node"];
    if (!typescriptVersion || !nodeTypesVersion) throw new Error("typecheck fixture dependencies missing");
    mkdirSync(consumerRoot, { recursive: true });
    writeFileSync(join(consumerRoot, "package.json"), JSON.stringify({ type: "module", private: true }));
    execFileSync(
      "npm",
      [
        "install",
        tarballPathCache!,
        `typescript@${typescriptVersion}`,
        `@types/node@${nodeTypesVersion}`,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ],
      { cwd: consumerRoot, stdio: "pipe" },
    );
    writeFileSync(
      join(consumerRoot, "index.ts"),
      `import { recoverDeadWorkerV2 } from ${JSON.stringify(`${packedPackageFixture.packageJson.name!}/team`)};\nvoid recoverDeadWorkerV2;\n`,
    );
    writeFileSync(join(consumerRoot, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: false,
        noEmit: true,
      },
      include: ["index.ts"],
    }));

    expect(() => execFileSync(
      process.execPath,
      [join(consumerRoot, "node_modules", "typescript", "bin", "tsc"), "-p", join(consumerRoot, "tsconfig.json")],
      { cwd: consumerRoot, stdio: "pipe" },
    )).not.toThrow();
  }, 120_000);

  it("rebuilds recovery CLI surfaces from source without committed bundles", () => {
    expect(packedPackageFixture.startedWithoutGeneratedBundles).toBe(true);

    const packedCli = join(packDirCache!, "package", "bridge", "cli.cjs");
    const apiHelp = execFileSync(
      process.execPath,
      [packedCli, "team", "api", "--help"],
      { cwd: tmpdir(), encoding: "utf-8" },
    );

    expect(apiHelp).toContain("recover-worker");
    expect(apiHelp).toContain("write-task-checkpoint");
    expect(apiHelp).toContain("read-recovery-result");
    expect(apiHelp).toContain("retry-task");

    const resultHelp = execFileSync(
      process.execPath,
      [packedCli, "team", "api", "read-recovery-result", "--help"],
      { cwd: tmpdir(), encoding: "utf-8" },
    );
    expect(resultHelp).toContain("team_name");
    expect(resultHelp).toContain("request_id");
  });

  it("packs the fixed worktree-paths dist with hidden Windows git subprocesses", () => {
    const source = readFileSync(
      join(PACKAGE_ROOT, "src", "lib", "worktree-paths.ts"),
      "utf-8",
    );
    const packedDist = readFileSync(
      join(
        packedPackageFixture.extractedPackageRoot,
        "dist",
        "lib",
        "worktree-paths.js",
      ),
      "utf-8",
    );

    expect(
      packedPackageFixture.files.has("dist/lib/worktree-paths.js"),
    ).toBe(true);
    expect(source.match(/windowsHide/g)).toHaveLength(8);
    expect(packedDist).not.toContain("execSync(");
    expect(packedDist.match(/windowsHide: true/g)).toHaveLength(8);
    expect(packedDist).toContain("gitTopLevelCacheMap");
  });

  it("packs the complete source-controlled plugin and hook payload", () => {
    const packedFiles = packedPackageFixture.files;
    const missing = listSourceControlledPackageFiles().filter(
      (file) => !packedFiles.has(file),
    );

    expect(missing).toEqual([]);
  });

  it("lists every phone payload file by hand and packs the tracked ones without bytecode caches", () => {
    const phonePaths = ["scripts/phone", "scripts/phone-gate.mjs"];
    // Tracked and untracked files that a checkout would ship; .gitignore drops __pycache__.
    const checkoutFiles = execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...phonePaths],
      { cwd: PACKAGE_ROOT, encoding: "utf-8" },
    )
      .split("\n")
      .filter(Boolean);
    expect(checkoutFiles.filter((file) => !PHONE_PAYLOADS.includes(file))).toEqual([]);
    // A listed name must be a file of the checkout: a name with no file would ship nothing and hide the mistake.
    expect(PHONE_PAYLOADS.filter((file: string) => !existsSync(join(PACKAGE_ROOT, file)))).toEqual([]);
    expect(PHONE_PAYLOADS.filter((file: string) => !checkoutFiles.includes(file))).toEqual([]);

    // The packed fixture is built from the git index, so only committed files can be in the tarball.
    const committedFiles = execFileSync(
      "git",
      ["ls-files", "--", ...phonePaths],
      { cwd: PACKAGE_ROOT, encoding: "utf-8" },
    )
      .split("\n")
      .filter(Boolean);
    expect(committedFiles.filter((file) => !packedPackageFixture.files.has(file))).toEqual([]);
    expect(
      [...packedPackageFixture.files].filter(
        (file) => file.startsWith("scripts/phone/") && /(^|\/)__pycache__\/|\.pyc$/.test(file),
      ),
    ).toEqual([]);
  });

  it("keeps packed plugin and MCP manifests wired to exact standard entrypoints", () => {
    const sourcePluginJson = JSON.parse(
      readFileSync(PLUGIN_JSON_PATH, "utf-8"),
    ) as PluginJson;

    expect(packedPackageFixture.pluginJson).toEqual(sourcePluginJson);
    expect(
      referencesStandardHooksManifest(packedPackageFixture.pluginJson.hooks),
    ).toBe(false);
    expect(
      referencesRootMcpConfig(packedPackageFixture.pluginJson.mcpServers),
    ).toBe(true);

    expect(packedPackageFixture.mcpServers).toEqual(readPluginMcpServers());
    expect(Object.values(packedPackageFixture.mcpServers)).toEqual([
      {
        command: "node",
        args: ["${CLAUDE_PLUGIN_ROOT}/bridge/mcp-server.cjs"],
      },
    ]);
  });

  it("executes the shared CLI bin wrapper", () => {
    const stdout = execFileSync(
      process.execPath,
      [CLI_BIN_TARGET, "--version"],
      {
        cwd: PACKAGE_ROOT,
        encoding: "utf-8",
      },
    ).trim();

    expect(stdout).toBe(readPackageJson().version);
  });

  it("models npm shim generation for POSIX and Windows command names without installing globally", () => {
    const packageJson = readPackageJson();
    const binNames = Object.entries(packageJson.bin ?? {})
      .filter(([, target]) => target === CLI_BIN_TARGET)
      .map(([name]) => name)
      .sort();

    expect(binNames).toEqual([...SUPPORTED_CLI_ALIASES].sort());
    expect(
      Object.fromEntries(
        binNames.map((name) => [name, expectedNpmShimNames(name)]),
      ),
    ).toEqual({
      "oh-my-claudecode": [
        "oh-my-claudecode",
        "oh-my-claudecode.cmd",
        "oh-my-claudecode.ps1",
      ],
      omc: ["omc", "omc.cmd", "omc.ps1"],
    });
  });

  it("keeps the packed package metadata aligned with the source bin aliases and installed npm shims", () => {
    const { packageJson: packedPackageJson } = packedPackageFixture;

    for (const alias of SUPPORTED_CLI_ALIASES) {
      expect(packedPackageJson.bin?.[alias]).toBe(CLI_BIN_TARGET);
    }

    const packedBinNames = Object.entries(packedPackageJson.bin ?? {})
      .filter(([, target]) => target === CLI_BIN_TARGET)
      .map(([name]) => name)
      .sort();

    expect(packedBinNames).toEqual([...SUPPORTED_CLI_ALIASES].sort());
    expect(
      Object.fromEntries(
        packedBinNames.map((name) => [name, expectedNpmShimNames(name)]),
      ),
    ).toEqual({
      "oh-my-claudecode": [
        "oh-my-claudecode",
        "oh-my-claudecode.cmd",
        "oh-my-claudecode.ps1",
      ],
      omc: ["omc", "omc.cmd", "omc.ps1"],
    });
  });
});

// Regression guard for #3494: the *built/packed* project-memory learner must never
// harvest arbitrary shell text (e.g. any command containing "npm test" / "npm run build")
// into the durable build.testCommand / build.buildCommand facts. Source was fixed by #3426,
// but dist is gitignored and rebuilt at prepack, so only an assertion over the shipped
// artifact catches source->dist drift that reintroduces the dangerous command harvesting.
describe("packed project-memory learner command-harvest regression (#3494)", () => {
  function projectMemoryDistDir(): string {
    return join(packDirCache!, "package", "dist", "hooks", "project-memory");
  }

  async function importPackedLearner(): Promise<{
    learnFromToolOutput: (
      toolName: string,
      toolInput: unknown,
      toolOutput: unknown,
      projectRoot: string,
      userMessage?: string,
    ) => Promise<void>;
    saveProjectMemory: (projectRoot: string, memory: unknown) => Promise<void>;
    loadProjectMemory: (projectRoot: string) => Promise<any>;
    SCHEMA_VERSION: unknown;
  }> {
    const dir = projectMemoryDistDir();
    const learner = await import(pathToFileURL(join(dir, "learner.js")).href);
    const storage = await import(pathToFileURL(join(dir, "storage.js")).href);
    const constants = await import(
      pathToFileURL(join(dir, "constants.js")).href
    );
    return {
      learnFromToolOutput: learner.learnFromToolOutput,
      saveProjectMemory: storage.saveProjectMemory,
      loadProjectMemory: storage.loadProjectMemory,
      SCHEMA_VERSION: constants.SCHEMA_VERSION,
    };
  }

  function createBaseMemory(
    projectRoot: string,
    schemaVersion: unknown,
  ): Record<string, unknown> {
    return {
      version: schemaVersion,
      lastScanned: Date.now(),
      projectRoot,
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
    };
  }

  it("ships a project-memory learner in the packed dist tree", () => {
    getPackedPackage();
    expect(existsSync(join(projectMemoryDistDir(), "learner.js"))).toBe(true);
  });

  it.each([
    ["npm test", "npm test"],
    ["npm run build", "npm run build"],
    [
      "compound pipeline containing npm test",
      "git diff --name-only | xargs npm test",
    ],
  ])(
    "does not harvest shell text into durable build/test commands: %s",
    async (_name, command) => {
      getPackedPackage();
      const {
        learnFromToolOutput,
        saveProjectMemory,
        loadProjectMemory,
        SCHEMA_VERSION,
      } = await importPackedLearner();

      const tempDir = mkdtempSync(join(tmpdir(), "omc-packed-learner-"));
      try {
        await saveProjectMemory(
          tempDir,
          createBaseMemory(tempDir, SCHEMA_VERSION),
        );

        await learnFromToolOutput(
          "Bash",
          { command },
          "Node.js v20.10.0",
          tempDir,
        );

        const updated = await loadProjectMemory(tempDir);
        expect(updated?.build.testCommand).toBeNull();
        expect(updated?.build.buildCommand).toBeNull();
        // Positive control: the learner still works (extracts env hints) so the null
        // assertions above cannot pass vacuously via a no-op learner.
        expect(
          updated?.customNotes.some(
            (note: { content: string }) => note.content === "Node.js v20.10.0",
          ),
        ).toBe(true);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it("does not overwrite existing trusted build/test commands from Bash command shape", async () => {
    getPackedPackage();
    const {
      learnFromToolOutput,
      saveProjectMemory,
      loadProjectMemory,
      SCHEMA_VERSION,
    } = await importPackedLearner();

    const tempDir = mkdtempSync(join(tmpdir(), "omc-packed-learner-"));
    try {
      const memory = createBaseMemory(tempDir, SCHEMA_VERSION);
      (memory.build as Record<string, unknown>).buildCommand = "trusted build";
      (memory.build as Record<string, unknown>).testCommand = "trusted test";
      await saveProjectMemory(tempDir, memory);

      await learnFromToolOutput(
        "Bash",
        { command: "npm test" },
        "Node.js v20.10.0",
        tempDir,
      );

      const updated = await loadProjectMemory(tempDir);
      expect(updated?.build.buildCommand).toBe("trusted build");
      expect(updated?.build.testCommand).toBe("trusted test");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
