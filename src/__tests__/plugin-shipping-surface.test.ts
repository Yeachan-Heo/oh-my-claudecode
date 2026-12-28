import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = join(__dirname, '..', '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'plugin-shipping-surface.mjs');
const shippingSurface = import(pathToFileURL(SCRIPT_PATH).href);
const tempRoots: string[] = [];

type FixtureOptions = {
  includeCoordinator?: boolean;
  includeMcpHelper?: boolean;
  trackCli?: boolean;
  coordinatorDigest?: string;
  coordinatorDecoyDigest?: string;
  trackedGeneratedTestPaths?: string[];
};

type Fixture = {
  root: string;
  coordinatorDigest: string;
};

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function git(root: string, args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'omc-plugin-shipping-surface-'));
  tempRoots.push(root);

  const canonicalClaudeMd = '<!-- OMC:START -->\nfixture\n<!-- OMC:END -->\n';
  const coordinatorDigest = options.coordinatorDigest ?? createHash('sha256')
    .update(canonicalClaudeMd)
    .digest('hex');

  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  mkdirSync(join(root, 'bridge'), { recursive: true });
  mkdirSync(join(root, 'dist'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });

  writeJson(join(root, 'package.json'), {
    name: 'fixture-plugin',
    version: '1.0.0',
    type: 'module',
    main: './dist/index.js',
    bin: { fixture: './bridge/cli.cjs' },
    files: ['dist/index.js', 'bridge/claude-md-coordinator.cjs'],
  });
  writeJson(join(root, '.claude-plugin', 'plugin.json'), {
    name: 'fixture-plugin',
    version: '1.0.0',
    mcpServers: './.mcp.json',
  });
  writeJson(join(root, '.mcp.json'), {
    mcpServers: {
      fixture: {
        command: 'node',
        args: ['${CLAUDE_PLUGIN_ROOT}/bridge/mcp-server.cjs'],
      },
    },
  });
  writeFileSync(join(root, '.gitignore'), 'dist/\nbridge/\n');
  writeFileSync(join(root, 'docs', 'CLAUDE.md'), canonicalClaudeMd);
  writeFileSync(join(root, 'dist', 'index.js'), "export { fixture } from './runtime.js';\n");
  writeFileSync(join(root, 'dist', 'runtime.js'), 'export const fixture = true;\n');
  writeFileSync(join(root, 'bridge', 'cli.cjs'), "module.exports = require('./mcp-server.cjs');\n");
  writeFileSync(join(root, 'bridge', 'mcp-server.cjs'), "module.exports = require('./mcp-helper.cjs');\n");
  if (options.includeMcpHelper !== false) {
    writeFileSync(join(root, 'bridge', 'mcp-helper.cjs'), 'module.exports = true;\n');
  }
  if (options.includeCoordinator !== false) {
    const decoy = options.coordinatorDecoyDigest ? `// ${options.coordinatorDecoyDigest}\n` : '';
    writeFileSync(
      join(root, 'bridge', 'claude-md-coordinator.cjs'),
      `#!/usr/bin/env node\n${decoy}if (process.argv.includes('--handshake')) process.stdout.write(JSON.stringify({ schemaVersion: 1, engineVersion: '1.0.0', sourceSha256: '${coordinatorDigest}' }));\n`,
    );
  }

  for (const repoPath of options.trackedGeneratedTestPaths ?? []) {
    const filePath = join(root, repoPath);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, 'module.exports = true;\n');
  }

  git(root, ['init', '--quiet']);
  git(root, ['config', 'user.name', 'Fixture']);
  git(root, ['config', 'user.email', 'fixture@example.test']);
  git(root, ['add', '.']);
  git(root, ['add', '-f', '--', 'dist/index.js', 'dist/runtime.js', 'bridge/mcp-server.cjs']);
  if (options.trackCli !== false) git(root, ['add', '-f', '--', 'bridge/cli.cjs']);
  if (options.includeMcpHelper !== false) git(root, ['add', '-f', '--', 'bridge/mcp-helper.cjs']);
  if (options.includeCoordinator !== false) git(root, ['add', '-f', '--', 'bridge/claude-md-coordinator.cjs']);
  if ((options.trackedGeneratedTestPaths?.length ?? 0) > 0) {
    git(root, ['add', '-f', '--', ...options.trackedGeneratedTestPaths!]);
  }
  git(root, ['commit', '--quiet', '-m', 'fixture']);

  return { root, coordinatorDigest };
}

function run(root: string, ...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

type ShippingSurfaceModule = {
  inspectPluginShippingSurface(root: string): { requiredPaths: string[] };
  collectSkillScriptPaths(root: string): Set<string>;
  OPTIONAL_GENERATED_PAYLOADS: Set<string>;
};

// bridge/ and dist/ hold build output, which a clean checkout lacks. The fixture writes a stand-in only at a path the
// shipping closure reports as missing there; any other missing path still fails the test.
const STAND_IN_ROOTS = ['bridge', 'dist'];
const STAND_IN_SOURCE = 'module.exports = true;\n';

function isStandInPath(repoPath: string): boolean {
  return STAND_IN_ROOTS.some(root => repoPath === root || repoPath.startsWith(`${root}/`));
}

function standInPathFor(root: string, message: string): string | null {
  const missing = /^required generated runtime file is missing: (.+)$/.exec(message);
  if (missing) return isStandInPath(missing[1]) ? missing[1] : null;
  const unresolved = /^reachable generated runtime module is missing: (.+) -> (.+)$/.exec(message);
  if (!unresolved) return null;
  const target = relative(root, join(root, dirname(unresolved[1]), unresolved[2])).split(sep).join('/');
  const repoPath = extname(target) ? target : `${target}.js`;
  return isStandInPath(repoPath) ? repoPath : null;
}

function inspectWithStandIns(module: ShippingSurfaceModule, root: string) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      return module.inspectPluginShippingSurface(root);
    } catch (error) {
      const repoPath = standInPathFor(root, error instanceof Error ? error.message : String(error));
      if (!repoPath) throw error;
      mkdirSync(dirname(join(root, repoPath)), { recursive: true });
      writeFileSync(join(root, repoPath), STAND_IN_SOURCE);
    }
  }
  throw new Error('shipping closure did not settle after 500 stand-ins');
}

// Copies this repository's manifests and scripts, and only the SessionStart group of hooks/hooks.json. Every other hook
// group would add scripts to parse on each inspection pass, and the requirement must come from SessionStart alone. The
// package payload has no directory entry for bridge/ or dist/: such an entry would require every built file there. So
// bridge/repo-map-refresh.cjs is required only because a copied script that SessionStart reaches names it.
function createShippedRuntimeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'omc-shipped-runtime-'));
  tempRoots.push(root);
  mkdirSync(join(root, 'hooks'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  cpSync(join(REPO_ROOT, '.claude-plugin'), join(root, '.claude-plugin'), { recursive: true });
  cpSync(join(REPO_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
  copyFileSync(join(REPO_ROOT, '.mcp.json'), join(root, '.mcp.json'));
  const shippedHooks = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8'));
  writeJson(join(root, 'hooks', 'hooks.json'), { hooks: { SessionStart: shippedHooks.hooks.SessionStart } });
  copyFileSync(join(REPO_ROOT, 'docs', 'CLAUDE.md'), join(root, 'docs', 'CLAUDE.md'));

  const shippedPackage = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  writeJson(join(root, 'package.json'), {
    name: shippedPackage.name,
    version: shippedPackage.version,
    type: 'module',
    main: './dist/index.js',
    files: shippedPackage.files.filter((entry: string) => entry !== 'bridge' && entry !== 'dist'),
  });

  const sourceSha256 = createHash('sha256').update(readFileSync(join(root, 'docs', 'CLAUDE.md'))).digest('hex');
  mkdirSync(join(root, 'bridge'), { recursive: true });
  writeFileSync(
    join(root, 'bridge', 'claude-md-coordinator.cjs'),
    `#!/usr/bin/env node\nif (process.argv.includes('--handshake')) process.stdout.write(JSON.stringify({ schemaVersion: 1, engineVersion: '${shippedPackage.version}', sourceSha256: '${sourceSha256}' }));\n`,
  );
  git(root, ['init', '--quiet']);
  return root;
}

describe('plugin shipping surface of this repository', () => {
  it('requires bridge/repo-map-refresh.cjs, the refresh child that SessionStart starts', async () => {
    const module: ShippingSurfaceModule = await shippingSurface;
    const surface = inspectWithStandIns(module, createShippedRuntimeFixture());
    expect(surface.requiredPaths).toContain('bridge/repo-map-refresh.cjs');
  }, 30_000);
});

describe('plugin shipping surface transaction', () => {
  it('resolves runtime dependencies beneath a symlinked trusted package root', async () => {
    const fixture = createFixture({ trackCli: false });
    const aliasParent = mkdtempSync(join(tmpdir(), 'omc-shipping-root-alias-'));
    tempRoots.push(aliasParent);
    const alias = join(aliasParent, 'package');
    symlinkSync(fixture.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const module = await shippingSurface;
    expect(module.inspectPluginShippingSurface(alias).stagePaths).toEqual(
      module.inspectPluginShippingSurface(fixture.root).stagePaths,
    );
  });
  it('fails closed when the declared coordinator is absent from a clean plugin checkout', () => {
    const fixture = createFixture({ includeCoordinator: false });

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'required generated runtime file is missing: bridge/claude-md-coordinator.cjs',
    );
  });

  it('fails closed when a declared session coordinator bundle is absent from a clean plugin checkout', () => {
    const fixture = createFixture();
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin',
      version: '1.0.0',
      type: 'module',
      main: './dist/index.js',
      bin: { fixture: './bridge/cli.cjs' },
      files: ['dist/index.js', 'bridge/claude-md-coordinator.cjs', 'bridge/session-coordinator-mcp.cjs'],
    });
    git(fixture.root, ['add', 'package.json']);
    git(fixture.root, ['commit', '--quiet', '-m', 'declare session coordinator bundle']);

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'required generated runtime file is missing: bridge/session-coordinator-mcp.cjs',
    );
  });

  it('ships the session coordinator bundle through the bridge directory and the build script, not an explicit files entry', () => {
    const packageJson = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      files: string[];
      scripts: Record<string, string>;
    };

    expect(packageJson.files).toContain('bridge');
    expect(packageJson.files).not.toContain('bridge/session-coordinator-mcp.cjs');
    expect(packageJson.scripts.build).toContain('npm run build:session-coordinator');
  });

  it('passes verify without the session coordinator bundle and inventories it when the bundle is present', async () => {
    const absent = createFixture();
    const absentResult = run(absent.root, 'verify');
    expect(absentResult.status).toBe(0);

    const module = await shippingSurface;
    expect(module.inspectPluginShippingSurface(absent.root).requiredPaths).not.toContain(
      'bridge/session-coordinator-mcp.cjs',
    );

    const present = createFixture();
    writeFileSync(join(present.root, 'bridge', 'session-coordinator-mcp.cjs'), 'module.exports = true;\n');
    const presentResult = run(present.root, 'verify');
    expect(presentResult.status).toBe(0);
    expect(module.inspectPluginShippingSurface(present.root).requiredPaths).toContain(
      'bridge/session-coordinator-mcp.cjs',
    );
  });

  it('passes verify without an optional built dist runtime module and inventories it when present', async () => {
    const reference = "const { join } = require('node:path');\njoin(__dirname, 'dist', 'lib', 'presence.js');\nmodule.exports = require('./mcp-server.cjs');\n";
    const absent = createFixture();
    writeFileSync(join(absent.root, 'bridge', 'cli.cjs'), reference);
    expect(run(absent.root, 'verify').status).toBe(0);

    const module = await shippingSurface;
    expect(module.inspectPluginShippingSurface(absent.root).requiredPaths).not.toContain('dist/lib/presence.js');

    const present = createFixture();
    writeFileSync(join(present.root, 'bridge', 'cli.cjs'), reference);
    mkdirSync(join(present.root, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(present.root, 'dist', 'lib', 'presence.js'), 'module.exports = true;\n');
    expect(run(present.root, 'verify').status).toBe(0);
    expect(module.inspectPluginShippingSurface(present.root).requiredPaths).toContain('dist/lib/presence.js');
  });

  it('treats hook-loaded memory runtime modules as optional built payloads', async () => {
    const cases = [
      { script: 'memory-capture.mjs', event: 'Stop', target: 'dist/hooks/memory-capture/capture.js' },
      { script: 'memory-recall.mjs', event: 'UserPromptSubmit', target: 'dist/hooks/memory-recall-bridge.cjs' },
      { script: 'memory-utility-posttool.mjs', event: 'PostToolUse', target: 'dist/hooks/memory-utility-bridge.cjs' },
    ];
    const module = await shippingSurface;

    for (const item of cases) {
      const targetParts = item.target.split('/').map(part => `'${part}'`).join(', ');
      const reference = `import { dirname, join } from 'node:path';\nimport { createRequire } from 'node:module';\nimport { fileURLToPath } from 'node:url';\nconst TARGET = join(dirname(fileURLToPath(import.meta.url)), '..', ${targetParts});\nconst require = createRequire(import.meta.url);\nexport function load() { return require(TARGET); }\n`;
      const configure = (fixture: Fixture) => {
        writeJson(join(fixture.root, 'package.json'), {
          name: 'fixture-plugin',
          version: '1.0.0',
          type: 'module',
          main: './dist/index.js',
          bin: { fixture: './bridge/cli.cjs' },
          files: ['dist/index.js', 'bridge/claude-md-coordinator.cjs', 'scripts'],
        });
        mkdirSync(join(fixture.root, 'scripts'), { recursive: true });
        writeFileSync(join(fixture.root, 'scripts', item.script), reference);
        mkdirSync(join(fixture.root, 'hooks'), { recursive: true });
        writeJson(join(fixture.root, 'hooks', 'hooks.json'), {
          hooks: {
            [item.event]: [{
              hooks: [{
                type: 'command',
                command: `\${CLAUDE_PLUGIN_ROOT}/scripts/${item.script}`,
              }],
            }],
          },
        });
        git(fixture.root, ['add', 'package.json', `scripts/${item.script}`, 'hooks/hooks.json']);
        git(fixture.root, ['commit', '--quiet', '-m', `add ${item.script} hook script`]);
      };

      const absent = createFixture();
      configure(absent);
      expect(run(absent.root, 'verify').status).toBe(0);
      expect(module.inspectPluginShippingSurface(absent.root).requiredPaths).not.toContain(item.target);

      const present = createFixture();
      configure(present);
      const targetPath = join(present.root, ...item.target.split('/'));
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, 'module.exports = {};\n');
      expect(run(present.root, 'verify').status).toBe(0);
      expect(module.inspectPluginShippingSurface(present.root).requiredPaths).toContain(item.target);
    }
  }, 30_000);

  it('fails closed when a reachable generated module is missing', () => {
    const fixture = createFixture({ includeMcpHelper: false });

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'reachable generated runtime module is missing: bridge/mcp-server.cjs -> ./mcp-helper.cjs',
    );
  });

  it('fails closed when a reachable module names the repo map refresh bundle and it is absent', async () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.root, 'bridge', 'mcp-server.cjs'),
      "require('./mcp-helper.cjs');\nconst { join } = require('node:path');\njoin(__dirname, 'bridge', 'repo-map-refresh.cjs');\n",
    );
    const module = await shippingSurface;

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'required generated runtime file is missing: bridge/repo-map-refresh.cjs',
    );

    writeFileSync(join(fixture.root, 'bridge', 'repo-map-refresh.cjs'), 'module.exports = true;\n');
    expect(module.inspectPluginShippingSurface(fixture.root).requiredPaths).toContain('bridge/repo-map-refresh.cjs');
  });

  it('discovers an ignored and untracked generated entrypoint after a build', async () => {
    const fixture = createFixture({ trackCli: false });
    const module = await shippingSurface;

    const surface = module.inspectPluginShippingSurface(fixture.root);

    expect(surface.ignoredUntrackedRequiredPaths).toEqual(['bridge/cli.cjs']);
    expect(surface.stagePaths).toEqual(['bridge/cli.cjs']);
  });

  it('expands declared generated directories into exact runtime payload files only', async () => {
    const fixture = createFixture();
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin', version: '1.0.0', type: 'module', main: './dist/index.js',
      bin: { fixture: './bridge/cli.cjs' },
      files: ['dist', 'bridge/claude-md-coordinator.cjs'],
    });
    mkdirSync(join(fixture.root, 'dist', 'fixtures'), { recursive: true });
    writeFileSync(join(fixture.root, 'dist', 'stale.js'), 'export default true;\n');
    writeFileSync(join(fixture.root, 'dist', 'stale.js.map'), '{}\n');
    writeFileSync(join(fixture.root, 'dist', 'fixtures', 'ignored.js'), 'export default true;\n');
    writeFileSync(join(fixture.root, 'dist', 'README.txt'), 'not runtime\n');
    const module = await shippingSurface;

    const surface = module.inspectPluginShippingSurface(fixture.root);

    expect(surface.requiredPaths).toContain('dist/stale.js');
    expect(surface.requiredPaths).not.toContain('dist/stale.js.map');
    expect(surface.requiredPaths).not.toContain('dist/fixtures/ignored.js');
    expect(surface.ignoredUntrackedRequiredPaths).toEqual(['dist/stale.js']);
    expect(surface.stagePaths).toEqual(['dist/stale.js']);

    const result = run(fixture.root, 'stage');

    expect(result.status).toBe(0);
    expect(git(fixture.root, ['diff', '--cached', '--name-only']).trim()).toBe('dist/stale.js');
  });

  it('excludes tracked generated test and fixture paths from the runtime baseline', async () => {
    const fixture = createFixture({
      trackedGeneratedTestPaths: [
        'dist/__tests__/generated.test.js',
        'bridge/fixtures/non-runtime.cjs',
      ],
    });
    const module = await shippingSurface;

    const surface = module.inspectPluginShippingSurface(fixture.root);

    expect(surface.requiredPaths).not.toContain('dist/__tests__/generated.test.js');
    expect(surface.requiredPaths).not.toContain('bridge/fixtures/non-runtime.cjs');
  });

  it('discovers helper-computed generated runtime children from local constant strings and arrays', () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.root, 'bridge', 'cli.cjs'),
      "const root = 'bridge'; const child = ['daemon.js']; const daemon = join(root, ...child); module.exports = require(daemon);\n",
    );
    writeFileSync(join(fixture.root, 'bridge', 'daemon.js'), 'module.exports = true;\n');

    const result = run(fixture.root, 'verify');

    expect(result.status).toBe(0);
  });

  it('fails closed when a helper-computed generated runtime child is missing', () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.root, 'bridge', 'cli.cjs'),
      "const root = 'bridge'; const child = ['daemon.js']; const daemon = join(root, ...child); module.exports = require(daemon);\n",
    );

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('required generated runtime file is missing: bridge/daemon.js');
  });

  it('unwraps safe URL path wrappers around static generated joins', () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.root, 'bridge', 'cli.cjs'),
      "const child = 'daemon.js'; module.exports = require(pathToFileURL(join('bridge', child)).href);\n",
    );
    writeFileSync(join(fixture.root, 'bridge', 'daemon.js'), 'module.exports = true;\n');

    const result = run(fixture.root, 'verify');

    expect(result.status).toBe(0);
  });

  it('resolves static new URL local runtime loads relative to import metadata', () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.root, 'bridge', 'cli.cjs'),
      "module.exports = require(new URL('./daemon.cjs', import.meta.url));\n",
    );
    writeFileSync(join(fixture.root, 'bridge', 'daemon.cjs'), 'module.exports = true;\n');

    const result = run(fixture.root, 'verify');

    expect(result.status).toBe(0);
  });

  it('constructs and executes an exact forced staging command for closure paths only', async () => {
    const fixture = createFixture({ trackCli: false });
    const module = await shippingSurface;

    expect(module.buildStageArguments(['bridge/cli.cjs', 'bridge/mcp-server.cjs', 'bridge/cli.cjs'])).toEqual([
      'add',
      '-f',
      '--',
      'bridge/cli.cjs',
      'bridge/mcp-server.cjs',
    ]);

    const result = run(fixture.root, 'stage');

    expect(result.status).toBe(0);
    expect(git(fixture.root, ['diff', '--cached', '--name-only']).trim()).toBe('bridge/cli.cjs');
  });

  it('stages a deletion from the prior runtime closure with its desired replacement', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.root, 'bridge', 'mcp-server.cjs'), 'module.exports = true;\n');
    unlinkSync(join(fixture.root, 'bridge', 'mcp-helper.cjs'));

    const result = run(fixture.root, 'stage');

    expect(result.status).toBe(0);
    expect(git(fixture.root, ['diff', '--cached', '--name-only']).trim().split(/\n/)).toEqual([
      'bridge/mcp-helper.cjs',
      'bridge/mcp-server.cjs',
    ]);
  });

  it('refuses deletion of an unrelated generated artifact', () => {
    const fixture = createFixture({ trackedGeneratedTestPaths: ['bridge/unrelated.cjs'] });
    unlinkSync(join(fixture.root, 'bridge', 'unrelated.cjs'));

    const result = run(fixture.root, 'stage');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to stage unrelated generated artifacts: bridge/unrelated.cjs');
    expect(git(fixture.root, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it('refuses unrelated ignored generated extras instead of broad staging', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.root, 'bridge', 'unrelated.cjs'), 'module.exports = true;\n');

    const result = run(fixture.root, 'stage');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to stage unrelated generated artifacts: bridge/unrelated.cjs');
    expect(git(fixture.root, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it('refuses ignored untracked dist runtime extras without broad staging', () => {
    const fixture = createFixture({ trackCli: false });
    writeFileSync(join(fixture.root, 'dist', 'unrelated.js'), 'export default true;\n');

    const result = run(fixture.root, 'stage');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to stage unrelated generated artifacts: dist/unrelated.js');
    expect(git(fixture.root, ['diff', '--cached', '--name-only'])).toBe('');
  });

  it('rejects a coordinator whose embedded source digest does not match docs/CLAUDE.md', () => {
    const fixture = createFixture({ coordinatorDigest: '0'.repeat(64) });

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('coordinator source digest mismatch');
  });

  it('rejects a correct digest decoy when the active coordinator handshake is stale', () => {
    const canonicalDigest = createHash('sha256')
      .update('<!-- OMC:START -->\nfixture\n<!-- OMC:END -->\n')
      .digest('hex');
    const fixture = createFixture({
      coordinatorDigest: '0'.repeat(64),
      coordinatorDecoyDigest: canonicalDigest,
    });

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('coordinator source digest mismatch');
  });

  it('rejects initial runtime entrypoints that escape through a symlink', () => {
    const fixture = createFixture();
    rmSync(join(fixture.root, 'bridge', 'cli.cjs'));
    symlinkSync('/etc/passwd', join(fixture.root, 'bridge', 'cli.cjs'));

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('must not traverse a symbolic link: bridge/cli.cjs');
  });

  it('verifies an ordinary committed runtime surface without staging anything', () => {
    const fixture = createFixture();

    const result = run(fixture.root, 'verify');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('0 ignored-and-untracked artifact(s) await staging');
    expect(git(fixture.root, ['status', '--porcelain'])).toBe('');
  });

  it('seeds the closure from recursive public package entrypoints and stages only those untracked artifacts', async () => {
    const fixture = createFixture();
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin',
      version: '1.0.0',
      type: 'module',
      main: './dist/index.js',
      types: './dist/public.d.ts',
      exports: {
        '.': { import: './dist/index.js', types: './dist/public.d.ts' },
        './public': ['./dist/public.js'],
      },
      bin: { fixture: './bridge/cli.cjs' },
      files: ['dist', 'bridge', 'bridge/claude-md-coordinator.cjs'],
    });
    writeFileSync(join(fixture.root, 'dist', 'public.js'), 'export default true;\n');
    writeFileSync(join(fixture.root, 'dist', 'public.d.ts'), "export * from './auxiliary.js';\n");
    writeFileSync(join(fixture.root, 'dist', 'auxiliary.d.ts'), "export * from './nested.js';\n");
    writeFileSync(join(fixture.root, 'dist', 'nested.d.ts'), 'export declare const nested: true;\n');
    const module = await shippingSurface;

    const surface = module.inspectPluginShippingSurface(fixture.root);

    expect(surface.ignoredUntrackedRequiredPaths).toEqual(['dist/auxiliary.d.ts', 'dist/nested.d.ts', 'dist/public.d.ts', 'dist/public.js']);
    expect(surface.stagePaths).toEqual(['dist/auxiliary.d.ts', 'dist/nested.d.ts', 'dist/public.d.ts', 'dist/public.js']);
  });

  it('rejects missing and escaping public package entrypoints', () => {
    const fixture = createFixture();
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin', version: '1.0.0', type: 'module', main: './dist/missing.js',
      bin: { fixture: './bridge/cli.cjs' }, files: ['dist', 'bridge', 'bridge/claude-md-coordinator.cjs'],
    });

    expect(run(fixture.root, 'verify').stderr).toContain('required generated runtime file is missing: dist/missing.js');

    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin', version: '1.0.0', type: 'module', main: '../outside.js',
      bin: { fixture: './bridge/cli.cjs' }, files: ['dist', 'bridge', 'bridge/claude-md-coordinator.cjs'],
    });

    expect(run(fixture.root, 'verify').stderr).toContain('package.json main must stay within the package root');
  });

  it('accepts a PR diff that changes only computed runtime closure artifacts', () => {
    const fixture = createFixture();
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'bridge', 'mcp-helper.cjs'), 'module.exports = { changed: true };\n');
    git(fixture.root, ['add', '-f', '--', 'bridge/mcp-helper.cjs']);
    git(fixture.root, ['commit', '--quiet', '-m', 'update generated runtime helper']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('plugin shipping surface PR check verified');
  });

  it('accepts a PR deletion from the previous runtime closure', () => {
    const fixture = createFixture();
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'bridge', 'mcp-server.cjs'), 'module.exports = true;\n');
    git(fixture.root, ['add', '-f', '--', 'bridge/mcp-server.cjs']);
    git(fixture.root, ['rm', '--quiet', '--', 'bridge/mcp-helper.cjs']);
    git(fixture.root, ['commit', '--quiet', '-m', 'remove obsolete generated runtime helper']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('plugin shipping surface PR check verified');
  });

  it('accepts a declaration counterpart reached from a base-owned declaration export', () => {
    const fixture = createFixture();
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin',
      version: '1.0.0',
      type: 'module',
      main: './dist/index.js',
      types: './dist/public.d.ts',
      bin: { fixture: './bridge/cli.cjs' },
      files: ['dist/index.js', 'dist/public.d.ts', 'bridge/claude-md-coordinator.cjs'],
    });
    writeFileSync(join(fixture.root, 'dist', 'public.d.ts'), "export * from './runtime.js';\n");
    git(fixture.root, ['add', 'package.json']);
    git(fixture.root, ['add', '-f', '--', 'dist/public.d.ts']);
    git(fixture.root, ['commit', '--quiet', '-m', 'declare public type entrypoint']);
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();

    writeFileSync(join(fixture.root, 'dist', 'runtime.d.ts'), 'export declare const fixture: true;\n');
    git(fixture.root, ['add', '-f', '--', 'dist/runtime.d.ts']);
    git(fixture.root, ['commit', '--quiet', '-m', 'add generated declaration counterpart']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('plugin shipping surface PR check verified');
  });

  it('rejects a PR diff with an out-of-closure generated artifact', () => {
    const fixture = createFixture();
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'bridge', 'unrelated.cjs'), 'module.exports = true;\n');
    git(fixture.root, ['add', '-f', '--', 'bridge/unrelated.cjs']);
    git(fixture.root, ['commit', '--quiet', '-m', 'add unrelated generated artifact']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'pull request changes generated artifacts outside the runtime closure: bridge/unrelated.cjs',
    );
  });

  it('does not let a base-owned generated directory bless a candidate-only runtime artifact', () => {
    const fixture = createFixture();
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin',
      version: '1.0.0',
      type: 'module',
      main: './dist/index.js',
      bin: { fixture: './bridge/cli.cjs' },
      files: ['dist', 'bridge'],
    });
    git(fixture.root, ['add', 'package.json']);
    git(fixture.root, ['commit', '--quiet', '-m', 'declare generated directories']);
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();

    writeFileSync(join(fixture.root, 'bridge', 'unrelated.cjs'), 'module.exports = true;\n');
    git(fixture.root, ['add', '-f', '--', 'bridge/unrelated.cjs']);
    git(fixture.root, ['commit', '--quiet', '-m', 'add candidate-only generated artifact']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'pull request changes generated artifacts outside the runtime closure: bridge/unrelated.cjs',
    );
  });

  it('rejects changes to a base-tracked generated module that is unreachable from plugin entrypoints', () => {
    const fixture = createFixture({ trackedGeneratedTestPaths: ['dist/unreachable.js'] });
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'dist', 'unreachable.js'), 'export const fixture = "unreachable change";\n');
    git(fixture.root, ['add', '-f', '--', 'dist/unreachable.js']);
    git(fixture.root, ['commit', '--quiet', '-m', 'change unreachable generated module']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'pull request changes generated artifacts outside the runtime closure: dist/unreachable.js',
    );
  });

  it('does not let a PR-controlled package files entry bless an unrelated artifact', () => {
    const fixture = createFixture();
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'bridge', 'unrelated.cjs'), 'module.exports = true;\n');
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin',
      version: '1.0.0',
      type: 'module',
      main: './dist/index.js',
      bin: { fixture: './bridge/cli.cjs' },
      files: ['dist', 'bridge', 'bridge/claude-md-coordinator.cjs', 'bridge/unrelated.cjs'],
    });
    git(fixture.root, ['add', 'package.json']);
    git(fixture.root, ['add', '-f', '--', 'bridge/unrelated.cjs']);
    git(fixture.root, ['commit', '--quiet', '-m', 'attempt to bless unrelated artifact']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'pull request changes generated artifacts outside the runtime closure: bridge/unrelated.cjs',
    );
  });

  it('does not let a PR-controlled generated directory bless new runtime candidates', () => {
    const fixture = createFixture();
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'dist', 'unrelated.js'), 'export default true;\n');
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin', version: '1.0.0', type: 'module', main: './dist/index.js',
      bin: { fixture: './bridge/cli.cjs' }, files: ['dist', 'bridge/claude-md-coordinator.cjs'],
    });
    git(fixture.root, ['add', 'package.json']);
    git(fixture.root, ['add', '-f', '--', 'dist/unrelated.js']);
    git(fixture.root, ['commit', '--quiet', '-m', 'attempt generated directory blessing']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'pull request changes generated artifacts outside the runtime closure: dist/unrelated.js',
    );
  });

  it('does not let a PR-controlled package exports target bless an unrelated artifact', () => {
    const fixture = createFixture();
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'dist', 'unrelated.js'), 'export default true;\n');
    writeJson(join(fixture.root, 'package.json'), {
      name: 'fixture-plugin', version: '1.0.0', type: 'module', main: './dist/index.js',
      exports: { '.': './dist/index.js', './unrelated': './dist/unrelated.js' },
      bin: { fixture: './bridge/cli.cjs' }, files: ['dist', 'bridge', 'bridge/claude-md-coordinator.cjs'],
    });
    git(fixture.root, ['add', 'package.json']);
    git(fixture.root, ['add', '-f', '--', 'dist/unrelated.js']);
    git(fixture.root, ['commit', '--quiet', '-m', 'attempt exports target blessing']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'pull request changes generated artifacts outside the runtime closure: dist/unrelated.js',
    );
  });

  it('does not bless an artifact mentioned only in a required-file comment', () => {
    const fixture = createFixture();
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'bridge', 'cli.cjs'), "// bridge/unrelated.cjs\nmodule.exports = require('./mcp-server.cjs');\n");
    writeFileSync(join(fixture.root, 'bridge', 'unrelated.cjs'), 'module.exports = true;\n');
    git(fixture.root, ['add', '-f', '--', 'bridge/cli.cjs', 'bridge/unrelated.cjs']);
    git(fixture.root, ['commit', '--quiet', '-m', 'attempt comment path blessing']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'pull request changes generated artifacts outside the runtime closure: bridge/unrelated.cjs',
    );
  });

  it('rejects ambiguous computed local generated runtime loads', () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.root, 'bridge', 'cli.cjs'),
      "const name = process.argv[2]; module.exports = require(join('bridge', name));\n",
    );

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('ambiguous local runtime load in bridge/cli.cjs');
  });

  it('rejects generated tests or fixtures reached by runtime code', () => {
    const fixture = createFixture();
    mkdirSync(join(fixture.root, 'bridge', 'fixtures'), { recursive: true });
    writeFileSync(join(fixture.root, 'bridge', 'cli.cjs'), "module.exports = require('./fixtures/runtime.cjs');\n");
    writeFileSync(join(fixture.root, 'bridge', 'fixtures', 'runtime.cjs'), 'module.exports = true;\n');

    const result = run(fixture.root, 'verify');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('generated test or fixture cannot enter runtime closure: bridge/fixtures/runtime.cjs');
  });

  it('rejects a pre-staged generated extra without changing the index', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.root, 'dist', 'unrelated.js'), 'export default true;\n');
    git(fixture.root, ['add', '-f', '--', 'dist/unrelated.js']);
    const before = git(fixture.root, ['diff', '--cached', '--name-only']);

    const result = run(fixture.root, 'stage');

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to stage unrelated generated artifacts: dist/unrelated.js');
    expect(git(fixture.root, ['diff', '--cached', '--name-only'])).toBe(before);
  });

  it('rejects malformed or missing PR base commits', () => {
    const fixture = createFixture();
    const malformed = run(fixture.root, 'check-pr', '--base', 'not-a-sha');
    const missing = run(fixture.root, 'check-pr', '--base', '0'.repeat(40));

    expect(malformed.status).not.toBe(0);
    expect(malformed.stderr).toContain('check-pr base must be a 40-character hexadecimal commit SHA');
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain(`check-pr base commit is not available: ${'0'.repeat(40)}`);
  });

  it('rejects a required generated runtime artifact that is not tracked at HEAD', () => {
    const fixture = createFixture({ trackCli: false });
    const base = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(fixture.root, 'README.md'), 'head commit\n');
    git(fixture.root, ['add', 'README.md']);
    git(fixture.root, ['commit', '--quiet', '-m', 'advance head']);

    const result = run(fixture.root, 'check-pr', '--base', base);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      'required generated runtime artifacts are not tracked at HEAD: bridge/cli.cjs',
    );
  });
  it('uses the unique merge base when the supplied local base is ahead of HEAD', () => {
    const fixture = createFixture();
    const head = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    const tree = git(fixture.root, ['rev-parse', `${head}^{tree}`]).trim();
    const aheadBase = git(fixture.root, ['commit-tree', tree, '-p', head, '-m', 'base ahead']).trim();

    const result = run(fixture.root, 'check-pr', '--base', aheadBase);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`since ${head}`);
  });

  it('rejects local check-pr histories without one unique merge base', () => {
    const fixture = createFixture();
    const head = git(fixture.root, ['rev-parse', 'HEAD']).trim();
    const tree = git(fixture.root, ['rev-parse', `${head}^{tree}`]).trim();
    const orphan = git(fixture.root, ['commit-tree', tree, '-m', 'orphan']).trim();

    expect(run(fixture.root, 'check-pr', '--base', orphan).stderr).toContain(
      'check-pr has no common merge base with HEAD',
    );

    const a1 = git(fixture.root, ['commit-tree', tree, '-p', head, '-m', 'a1']).trim();
    const b1 = git(fixture.root, ['commit-tree', tree, '-p', head, '-m', 'b1']).trim();
    const a2 = git(fixture.root, ['commit-tree', tree, '-p', a1, '-p', b1, '-m', 'a2']).trim();
    const b2 = git(fixture.root, ['commit-tree', tree, '-p', b1, '-p', a1, '-m', 'b2']).trim();
    expect(git(fixture.root, ['merge-base', '--all', a2, b2]).trim().split(/\s+/)).toHaveLength(2);
    git(fixture.root, ['checkout', '--quiet', '--detach', b2]);

    expect(run(fixture.root, 'check-pr', '--base', a2).stderr).toContain(
      'check-pr has ambiguous merge bases: 2',
    );
  });
});

describe('dist loads in scripts keep their path literal', () => {
  // The shipping check resolves a dist module named by a join(...) whose segments after `dist` are literal, and a missing
  // one fails verify unless it is listed as optional. A computed path is not resolved at all. Each exception names a
  // script that no hook, manifest or bridge loads.
  const EXCEPTIONS: Record<string, string> = {
    'scripts/smoke-multirepo.mjs': 'CI smoke test: only scripts/ci/check-multirepo-paths.mjs names it',
  };
  const DIST_ROOT_NAME = /^dist(Root|Dir)?$/i;
  const DIST_SEGMENT = /(^|\/)dist(\/|$)/;

  function scriptFiles(dir: string): string[] {
    return readdirSync(join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : scriptFiles(path);
      if (/\.test\.|\.d\.ts$/.test(entry.name)) return [];
      return /\.(mjs|cjs|js)$/.test(entry.name) ? [path] : [];
    });
  }

  function dynamicDistCall(call: ts.CallExpression, variables: Map<string, ts.Expression>, source: ts.SourceFile): boolean {
    const callee = call.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
    if (name !== 'join' && name !== 'resolve') return false;
    let distSeen = false;
    let dynamic = false;
    let variableRoot = false;
    for (const arg of call.arguments) {
      if (ts.isStringLiteralLike(arg)) {
        if (DIST_SEGMENT.test(arg.text)) distSeen = true;
        continue;
      }
      if (!distSeen && ts.isIdentifier(arg)) {
        // A dist root held in a variable: its name, or its initializer naming the dist folder.
        const initializer = variables.get(arg.text);
        if (DIST_ROOT_NAME.test(arg.text) || (initializer && /['"`]dist['"`\/]/.test(initializer.getText(source)))) variableRoot = true;
      }
      if (distSeen) dynamic = true;
    }
    // A literal dist segment makes the call static, unless a value follows it; a dist root held in a variable is never static.
    return dynamic || (variableRoot && !distSeen);
  }

  function dynamicDistText(node: ts.Node): boolean {
    // A template or a string concatenation that ends a literal at `dist/` and then takes a value.
    if (ts.isTemplateExpression(node)) {
      const texts = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
      return texts.slice(0, -1).some((text) => /(^|\/)dist\/$/.test(text));
    }
    return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
      && ts.isStringLiteralLike(node.left) && /(^|\/)dist\/$/.test(node.left.text);
  }

  function dynamicDistLoads(): string[] {
    const found: string[] = [];
    for (const path of [...scriptFiles('scripts'), ...scriptFiles('templates/hooks')]) {
      if (path in EXCEPTIONS) continue;
      const text = readFileSync(join(REPO_ROOT, path), 'utf8');
      if (!text.includes('dist')) continue;
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const variables = new Map<string, ts.Expression>();
      const collect = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          variables.set(node.name.text, node.initializer);
        }
        ts.forEachChild(node, collect);
      };
      collect(source);
      const visit = (node: ts.Node): void => {
        const dynamic = (ts.isCallExpression(node) && dynamicDistCall(node, variables, source)) || dynamicDistText(node);
        if (dynamic) found.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    return found;
  }

  it('spells the dist path with literal segments in every script that loads it', () => {
    expect(dynamicDistLoads()).toEqual([]);
  });
});

describe('skill script references', () => {
  // A skill, command or agent runs ${CLAUDE_PLUGIN_ROOT}/scripts/<file> with the file named in its markdown. The shipping
  // closure starts from each such file, so it ships with the modules it imports, and a missing file fails verify.
  // Copy of SKILL_SCRIPT_REFERENCE in scripts/plugin-shipping-surface.mjs: the name must end in a script extension, and a placeholder
  // (`<x>`, `*`, `{`, `$`, `...`) or a longer word after it is not a name.
  const SKILL_REFERENCE = /PLUGIN_ROOT[^\s"'`/]*"?\/scripts\/((?:[\w.-]+\/)*[\w.-]+\.(?:mjs|cjs|js|sh|py))(?!\.?[\w<*{$\/-])/g;
  const SKILL_DIRECTORIES = ['skills', 'commands', 'agents'].filter(dir => existsSync(join(REPO_ROOT, dir)));

  function namedScripts(dir: string): string[] {
    return readdirSync(join(REPO_ROOT, dir), { withFileTypes: true }).flatMap(entry => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return namedScripts(path);
      if (!entry.name.endsWith('.md')) return [];
      const names: string[] = [];
      for (const match of readFileSync(join(REPO_ROOT, path), 'utf8').matchAll(SKILL_REFERENCE)) {
        names.push(`scripts/${match[1]}`);
      }
      return names;
    });
  }

  function commitSkillFixture(root: string): void {
    git(root, ['add', '.']);
    git(root, ['commit', '--quiet', '-m', 'skill script']);
  }

  it.each([
    ['node "${CLAUDE_PLUGIN_ROOT}/scripts/session-guard-cli.mjs" x', ['session-guard-cli.mjs']],
    ['node "$CLAUDE_PLUGIN_ROOT"/scripts/provider/provider-accounts.cjs <command>', ['provider/provider-accounts.cjs']],
    ['cli="${CLAUDE_PLUGIN_ROOT:-${OMC_PLUGIN_ROOT:-}}/scripts/session-guard-cli.mjs"', ['session-guard-cli.mjs']],
    ['Run ${CLAUDE_PLUGIN_ROOT}/scripts/perf-profile.mjs.', ['perf-profile.mjs']],
    ['bash "${OMC_SETUP_PLUGIN_ROOT:-${CLAUDE_PLUGIN_ROOT}}/scripts/setup-progress.sh" save', ['setup-progress.sh']],
    ['see ${CLAUDE_PLUGIN_ROOT}/scripts/setup-<x>.sh for details', []],
    ['${CLAUDE_PLUGIN_ROOT}/scripts/lib/*.mjs', []],
    ['${CLAUDE_PLUGIN_ROOT}/scripts/...', []],
    ['${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs.bak', []],
    ['${CLAUDE_PLUGIN_ROOT}/scripts/x.mjsx', []],
    ['${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs-old', []],
    ['${CLAUDE_PLUGIN_ROOT}/scripts/a.mjs/b', []],
    ['$CLAUDE_SKILL_DIR/../../scripts/x.mjs', []],
    ['${CLAUDE_PLUGIN_ROOT}/scripts/$NAME.mjs', []],
    ['"${CLAUDE_PLUGIN_ROOT}/scripts/x.mjs"', ['x.mjs']],
  ])('reads the script name from %s as %j', (text, expected) => {
    expect([...text.matchAll(SKILL_REFERENCE)].map(match => match[1])).toEqual(expected);
  });

  it('names only scripts that exist in this repository', () => {
    const names = SKILL_DIRECTORIES.flatMap(namedScripts);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter(name => !existsSync(join(REPO_ROOT, name)))).toEqual([]);
  });

  it('makes every script that a skill names an entrypoint of the closure', async () => {
    const module: ShippingSurfaceModule = await shippingSurface;
    const named = [...new Set(SKILL_DIRECTORIES.flatMap(namedScripts))].sort();
    expect([...module.collectSkillScriptPaths(REPO_ROOT)].sort()).toEqual(named);
  });

  it('puts a skill-named script and the modules it imports in the closure', async () => {
    const module: ShippingSurfaceModule = await shippingSurface;
    const fixture = createFixture();
    mkdirSync(join(fixture.root, 'skills', 'demo'), { recursive: true });
    mkdirSync(join(fixture.root, 'scripts', 'lib'), { recursive: true });
    writeFileSync(join(fixture.root, 'skills', 'demo', 'SKILL.md'), 'Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/demo-tool.mjs"`.\n');
    writeFileSync(join(fixture.root, 'scripts', 'demo-tool.mjs'), "import { helper } from './lib/demo-helper.mjs';\nconsole.log(helper);\n");
    writeFileSync(join(fixture.root, 'scripts', 'lib', 'demo-helper.mjs'), 'export const helper = 1;\n');
    commitSkillFixture(fixture.root);

    expect(module.inspectPluginShippingSurface(fixture.root).requiredPaths)
      .toEqual(expect.arrayContaining(['scripts/demo-tool.mjs', 'scripts/lib/demo-helper.mjs']));
  });

  it('fails verify and names the file when a skill names a missing script', () => {
    const fixture = createFixture();
    mkdirSync(join(fixture.root, 'skills', 'demo'), { recursive: true });
    writeFileSync(join(fixture.root, 'skills', 'demo', 'SKILL.md'), 'Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/no-such-tool.mjs"`.\n');
    commitSkillFixture(fixture.root);

    const result = run(fixture.root, 'verify');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('scripts/no-such-tool.mjs');
  });
});

describe('optional generated payloads have a source', () => {
  // Each entry is a dist module that a script loads inside try/catch, so the build may omit it. The entry is only a permission
  // for a missing file; it must name a module the build compiles from src, or the list would keep a name that no build produces.
  // A bridge/*.cjs entry is built by a script, which names both the output and the source. This test reads the sources only,
  // so it needs no build.
  const CJS_BUILDERS = readdirSync(join(REPO_ROOT, 'scripts'))
    .filter(name => /^build-.*\.mjs$/.test(name))
    .map(name => ({ name, text: readFileSync(join(REPO_ROOT, 'scripts', name), 'utf8') }));

  it('gives each dist/**/*.js entry a src twin with the same path', async () => {
    const module: ShippingSurfaceModule = await shippingSurface;
    const jsEntries = [...module.OPTIONAL_GENERATED_PAYLOADS].filter(path => path.endsWith('.js'));
    expect(jsEntries.length).toBeGreaterThan(0);
    const missing = jsEntries
      .map(path => `src/${path.slice('dist/'.length, -'.js'.length)}.ts`)
      .filter(source => !existsSync(join(REPO_ROOT, source)));
    expect(missing).toEqual([]);
  });

  it('names a source for each bridge/*.cjs entry and the build script that writes it', async () => {
    const module: ShippingSurfaceModule = await shippingSurface;
    const cjsEntries = [...module.OPTIONAL_GENERATED_PAYLOADS].filter(path => path.endsWith('.cjs'));
    for (const path of cjsEntries) {
      const builder = CJS_BUILDERS.find(script => script.text.includes(`const outfile = '${path}'`));
      expect(builder, `no build script writes ${path}`).toBeDefined();
      const entry = /entryPoints: \['([^']+)'\]/.exec(builder!.text)?.[1];
      expect(entry, `${builder!.name} names no entry point`).toBeDefined();
      expect(existsSync(join(REPO_ROOT, entry!)), `${builder!.name} entry ${entry} is missing`).toBe(true);
    }
  });
});
