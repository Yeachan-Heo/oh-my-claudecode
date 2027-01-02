import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildSync } from 'esbuild';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const REPO_ROOT = join(__dirname, '..', '..');
const SETUP_SCRIPT = join(REPO_ROOT, 'scripts', 'setup-claude-md.sh');
const CONFIG_DIR_HELPER = join(REPO_ROOT, 'scripts', 'lib', 'config-dir.sh');
const LEGACY_GUIDES_FIXTURE = join(REPO_ROOT, 'src', 'installer', '__tests__', 'fixtures', 'legacy-guides.json');

interface LegacyGuideFixture {
  id: string;
  lineCount: number;
  dataBase64: string;
}

function staticLegacyGuide(lineCount: number): string {
  const fixture = JSON.parse(readFileSync(LEGACY_GUIDES_FIXTURE, 'utf-8')) as { variants: LegacyGuideFixture[] };
  const variant = fixture.variants.find(candidate => candidate.lineCount === lineCount);
  if (!variant) throw new Error(`Missing static ${lineCount}-line legacy guide fixture`);
  return Buffer.from(variant.dataBase64, 'base64').toString('utf-8');
}

const LEGACY_583_LINE_GUIDE = staticLegacyGuide(583);
const LEGACY_292_LINE_GUIDE = staticLegacyGuide(292);

const tempRoots: string[] = [];
const COMMITTED_COORDINATOR = 'bridge/claude-md-coordinator.cjs';

interface CoordinatorHandshake {
  schemaVersion: number;
  engineVersion: string;
  sourceSha256: string;
}

function exportCommittedPlugin(pluginRoot: string) {
  mkdirSync(pluginRoot, { recursive: true });
  const result = spawnSync('git', ['checkout-index', '--all', `--prefix=${pluginRoot}/`], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  });
  if (result.status !== 0) {
    throw new Error(`Unable to export tracked plugin tree: ${result.stderr}`);
  }
}

function installSetupSurface(pluginRoot: string): void {
  mkdirSync(join(pluginRoot, 'scripts', 'lib'), { recursive: true });
  copyFileSync(SETUP_SCRIPT, join(pluginRoot, 'scripts', 'setup-claude-md.sh'));
  copyFileSync(CONFIG_DIR_HELPER, join(pluginRoot, 'scripts', 'lib', 'config-dir.sh'));
}

function createCommittedPluginFixture() {
  const root = mkdtempSync(join(tmpdir(), 'omc-committed-plugin-'));
  tempRoots.push(root);

  const pluginRoot = join(root, 'plugin');
  const projectRoot = join(root, 'project');
  const homeRoot = join(root, 'home');
  exportCommittedPlugin(pluginRoot);
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(homeRoot, { recursive: true });

  return {
    pluginRoot,
    projectRoot,
    homeRoot,
    scriptPath: join(pluginRoot, 'scripts', 'setup-claude-md.sh'),
  };
}

function coordinatorHandshake(coordinator: string): CoordinatorHandshake {
  const result = spawnSync('node', [coordinator, '--handshake'], { encoding: 'utf-8' });
  if (result.status !== 0) {
    throw new Error(`Coordinator handshake failed: ${result.stderr}`);
  }
  return JSON.parse(result.stdout) as CoordinatorHandshake;
}

// The committed coordinator is refreshed by release builds, so older tracked builds
// render the bare canonical block while rebuilt builds record the content digest.
// Accept only those two exact renderings and verify the digest whenever it is present.
function expectInstalledManagedClaudeMd(installed: string, canonical: string): void {
  const start = '<!-- OMC:START -->\n';
  const end = '<!-- OMC:END -->\n';
  expect(canonical.startsWith(start)).toBe(true);
  expect(canonical.endsWith(end)).toBe(true);
  const inner = canonical.slice(start.length, canonical.length - end.length);
  const digest = createHash('sha256').update(inner, 'utf8').digest('hex');
  const withDigest = `${start}<!-- OMC:DIGEST:${digest} -->\n${inner}${end}`;
  if (installed === canonical) return;
  expect(installed).toBe(withDigest);
}

// Fixture compilation exercises coordinator behavior with synthetic documents. It
// does not prove that a clean plugin checkout ships a runnable coordinator; the
// issue #3476 suite below tests that committed runtime surface.
function buildCoordinatorFixture(pluginRoot: string, claudeMdContent: string, version = '9.9.9') {
  mkdirSync(join(pluginRoot, 'bridge'), { recursive: true });
  buildSync({
    entryPoints: [join(REPO_ROOT, 'src', 'cli', 'claude-md-coordinator.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: join(pluginRoot, 'bridge', 'claude-md-coordinator.cjs'),
    external: ['node:crypto', 'node:fs', 'node:path'],
    define: {
      __OMC_COORDINATOR_ENGINE_VERSION__: JSON.stringify(version),
      __OMC_COORDINATOR_SOURCE_SHA256__: JSON.stringify(createHash('sha256').update(claudeMdContent).digest('hex')),
    },
  });
  mkdirSync(join(pluginRoot, 'skills', 'wiki'), { recursive: true });
  writeFileSync(join(pluginRoot, 'skills', 'wiki', 'SKILL.md'), `---
name: wiki
description: Test fixture reference skill
user-invocable: false
---

# Test OMC Reference
`);
}

function createPluginFixture(claudeMdContent: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-setup-claude-md-')));
  tempRoots.push(root);

  const pluginRoot = join(root, 'plugin');
  const projectRoot = join(root, 'project');
  const homeRoot = join(root, 'home');

  mkdirSync(join(pluginRoot, 'scripts', 'lib'), { recursive: true });
  mkdirSync(join(pluginRoot, 'docs'), { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(homeRoot, { recursive: true });

  copyFileSync(SETUP_SCRIPT, join(pluginRoot, 'scripts', 'setup-claude-md.sh'));
  copyFileSync(CONFIG_DIR_HELPER, join(pluginRoot, 'scripts', 'lib', 'config-dir.sh'));
  writeFileSync(join(pluginRoot, 'docs', 'CLAUDE.md'), claudeMdContent);
  buildCoordinatorFixture(pluginRoot, claudeMdContent);

  return {
    pluginRoot,
    projectRoot,
    homeRoot,
    scriptPath: join(pluginRoot, 'scripts', 'setup-claude-md.sh'),
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
const EXCLUDE_TEST_CLAUDE_MD = `<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`;
const EXCLUDE_BEGIN_MARKER = '# BEGIN OMC local artifacts';
const EXCLUDE_END_MARKER = '# END OMC local artifacts';
const EXCLUDE_SEED = 'node_modules/\n';
const WIKI_SHARED_RULES = ['!.omc/wiki-shared/', '!.omc/wiki-shared/**'];
// The block as written before the wiki-shared rules existed.
const BLOCK_BEFORE_WIKI_SHARED = [
  EXCLUDE_BEGIN_MARKER,
  '!/.omc/',
  '.omc/*',
  '!.omc/skills/',
  '!.omc/skills/**',
  '.omx/',
  EXCLUDE_END_MARKER,
].join('\n') + '\n';
// The block as written before the .omx/ rule existed.
const BLOCK_BEFORE_OMX = [
  EXCLUDE_BEGIN_MARKER,
  '!/.omc/',
  '.omc/*',
  '!.omc/skills/',
  '!.omc/skills/**',
  EXCLUDE_END_MARKER,
].join('\n') + '\n';

interface ExcludeFixture {
  projectRoot: string;
  homeRoot: string;
  scriptPath: string;
  excludePath: string;
}

function excludeTestEnv(homeRoot: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: homeRoot, USERPROFILE: homeRoot, OMC_HOME: join(homeRoot, 'omc-home') };
}

/** A plugin checkout and a git repository with the given exclude file content, or none when it is omitted. */
function gitProjectFixture(excludeSeed?: string): ExcludeFixture {
  const fixture = createPluginFixture(EXCLUDE_TEST_CLAUDE_MD);
  const init = spawnSync('git', ['init'], { cwd: fixture.projectRoot, env: excludeTestEnv(fixture.homeRoot), encoding: 'utf-8' });
  expect(init.status).toBe(0);
  const excludePath = join(fixture.projectRoot, '.git', 'info', 'exclude');
  if (excludeSeed !== undefined) writeFileSync(excludePath, excludeSeed);
  return { ...fixture, excludePath };
}

function runLocalSetup(fixture: ExcludeFixture) {
  return spawnSync('bash', [fixture.scriptPath, 'local'], {
    cwd: fixture.projectRoot,
    env: excludeTestEnv(fixture.homeRoot),
    encoding: 'utf-8',
  });
}

/** The rule lines between the block markers, in file order. */
function blockRules(text: string): string[] {
  const lines = text.split('\n');
  const begin = lines.indexOf(EXCLUDE_BEGIN_MARKER);
  const end = lines.indexOf(EXCLUDE_END_MARKER);
  expect(begin).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(begin);
  return lines.slice(begin + 1, end);
}

function checkIgnore(fixture: ExcludeFixture, path: string) {
  return spawnSync('git', ['check-ignore', '-v', path], {
    cwd: fixture.projectRoot,
    env: excludeTestEnv(fixture.homeRoot),
    encoding: 'utf-8',
  });
}

/** Exit status only: 1 when the path is not ignored. With `-v` a negation rule counts as a match and exits 0. */
function checkIgnoreQuiet(fixture: ExcludeFixture, path: string) {
  return spawnSync('git', ['check-ignore', '-q', path], {
    cwd: fixture.projectRoot,
    env: excludeTestEnv(fixture.homeRoot),
    encoding: 'utf-8',
  });
}

/** Pages under .omc/wiki/ stay ignored by git, and pages under .omc/wiki-shared/ are not ignored. */
function expectTeamWikiTrackable(fixture: ExcludeFixture): void {
  const files = ['.omc/wiki/private.md', '.omc/wiki-shared/team.md'];
  for (const file of files) {
    const target = join(fixture.projectRoot, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `# ${file}\n`);
  }

  const privateIgnored = checkIgnore(fixture, '.omc/wiki/private.md');
  expect(privateIgnored.status).toBe(0);
  expect(privateIgnored.stdout).toContain('.omc/*');

  expect(checkIgnoreQuiet(fixture, '.omc/wiki-shared/team.md').status).toBe(1);

  const untracked = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: fixture.projectRoot,
    env: excludeTestEnv(fixture.homeRoot),
    encoding: 'utf-8',
  });
  expect(untracked.status).toBe(0);
  expect(untracked.stdout).toContain('.omc/wiki-shared/team.md');
  expect(untracked.stdout).not.toContain('.omc/wiki/private.md');
}

describe('local git exclude keeps the team wiki trackable', () => {
  it('writes a new block with the wiki-shared rules after the skills rules, and the private wiki stays ignored', () => {
    const fixture = gitProjectFixture(EXCLUDE_SEED);

    const result = runLocalSetup(fixture);
    expect(result.status).toBe(0);
    expect(blockRules(readFileSync(fixture.excludePath, 'utf-8'))).toEqual([
      '!/.omc/',
      '.omc/*',
      '!.omc/skills/',
      '!.omc/skills/**',
      '.omx/',
      ...WIKI_SHARED_RULES,
    ]);
    expectTeamWikiTrackable(fixture);
  });

  it('completes a block written before the wiki-shared rules, with the same bytes as a new block', () => {
    const fresh = gitProjectFixture(EXCLUDE_SEED);
    expect(runLocalSetup(fresh).status).toBe(0);

    const upgraded = gitProjectFixture(`${EXCLUDE_SEED}\n${BLOCK_BEFORE_WIKI_SHARED}`);
    const result = runLocalSetup(upgraded);
    expect(result.status).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('Updated OMC git exclude');

    expect(readFileSync(upgraded.excludePath, 'utf-8')).toBe(readFileSync(fresh.excludePath, 'utf-8'));
    expectTeamWikiTrackable(upgraded);
  });

  it('completes a block written before the .omx/ rule, with the same bytes as a new block', () => {
    const fresh = gitProjectFixture(EXCLUDE_SEED);
    expect(runLocalSetup(fresh).status).toBe(0);

    const upgraded = gitProjectFixture(`${EXCLUDE_SEED}\n${BLOCK_BEFORE_OMX}`);
    const result = runLocalSetup(upgraded);
    expect(result.status).toBe(0);

    expect(readFileSync(upgraded.excludePath, 'utf-8')).toBe(readFileSync(fresh.excludePath, 'utf-8'));
    expectTeamWikiTrackable(upgraded);
  });

  it('does not repeat any rule when setup runs again, for a new block and for a completed one', () => {
    const fresh = gitProjectFixture(EXCLUDE_SEED);
    expect(runLocalSetup(fresh).status).toBe(0);
    const freshAfterFirst = readFileSync(fresh.excludePath, 'utf-8');
    const freshAgain = runLocalSetup(fresh);
    expect(freshAgain.status).toBe(0);
    expect(`${freshAgain.stdout}\n${freshAgain.stderr}`).toContain('OMC git exclude already configured');
    expect(readFileSync(fresh.excludePath, 'utf-8')).toBe(freshAfterFirst);

    const upgraded = gitProjectFixture(`${EXCLUDE_SEED}\n${BLOCK_BEFORE_WIKI_SHARED}`);
    expect(runLocalSetup(upgraded).status).toBe(0);
    const upgradedAfterFirst = readFileSync(upgraded.excludePath, 'utf-8');
    const upgradedAgain = runLocalSetup(upgraded);
    expect(upgradedAgain.status).toBe(0);
    expect(`${upgradedAgain.stdout}\n${upgradedAgain.stderr}`).toContain('OMC git exclude already configured');
    expect(readFileSync(upgraded.excludePath, 'utf-8')).toBe(upgradedAfterFirst);
    expect(upgradedAfterFirst.match(/^!\.omc\/wiki-shared\/$/gm)).toHaveLength(1);
    expect(upgradedAfterFirst.match(/^!\.omc\/wiki-shared\/\*\*$/gm)).toHaveLength(1);
    expect(upgradedAfterFirst.match(/^# BEGIN OMC local artifacts$/gm)).toHaveLength(1);
  });

  it('closes a block that lost its end marker with the missing rules, and keeps the lines it had', () => {
    const fixture = gitProjectFixture(`${EXCLUDE_SEED}\n${EXCLUDE_BEGIN_MARKER}\n!/.omc/\n.omc/*\n!.omc/skills/\n!.omc/skills/**\n.omx/\n`);

    const result = runLocalSetup(fixture);
    expect(result.status).toBe(0);
    expect(readFileSync(fixture.excludePath, 'utf-8')).toBe(
      `${EXCLUDE_SEED}\n${EXCLUDE_BEGIN_MARKER}\n!/.omc/\n.omc/*\n!.omc/skills/\n!.omc/skills/**\n.omx/\n` +
        `!.omc/wiki-shared/\n!.omc/wiki-shared/**\n${EXCLUDE_END_MARKER}\n`,
    );
  });
});

describe('setup-claude-md.sh committed plugin shipping surface (issue #3476)', () => {
  it('tracks the coordinator artifact required by plugin setup', () => {
    const result = spawnSync('git', ['ls-files', '--error-unmatch', '--', COMMITTED_COORDINATOR], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(COMMITTED_COORDINATOR);
  });

  it('embeds the SHA-256 of the exact committed docs/CLAUDE.md bytes', () => {
    const fixture = createCommittedPluginFixture();
    const handshake = coordinatorHandshake(join(fixture.pluginRoot, COMMITTED_COORDINATOR));
    const sourceSha256 = createHash('sha256')
      .update(readFileSync(join(fixture.pluginRoot, 'docs', 'CLAUDE.md')))
      .digest('hex');

    expect(handshake.schemaVersion).toBe(1);
    expect(handshake.sourceSha256).toBe(sourceSha256);
  });

  it('runs local setup from a source-only tracked plugin checkout without a consumer build', () => {
    const fixture = createCommittedPluginFixture();
    expect(existsSync(join(fixture.pluginRoot, 'node_modules'))).toBe(false);

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: { ...process.env, HOME: fixture.homeRoot },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expectInstalledManagedClaudeMd(
      readFileSync(join(fixture.projectRoot, '.claude', 'CLAUDE.md'), 'utf-8'),
      readFileSync(join(fixture.pluginRoot, 'docs', 'CLAUDE.md'), 'utf-8'),
    );
    expect(readFileSync(join(fixture.projectRoot, '.claude', 'skills', 'wiki', 'SKILL.md'), 'utf-8'))
      .toBe(readFileSync(join(fixture.pluginRoot, 'skills', 'wiki', 'SKILL.md'), 'utf-8'));
  });

  it('skips global CLAUDE.md writes before invoking the committed coordinator when disabled', () => {
    const fixture = createCommittedPluginFixture();
    const configDir = join(fixture.homeRoot, 'custom-profile');
    const userClaude = Buffer.from('# User CLAUDE\r\nKeep exact bytes.\r\n');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), userClaude);
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ claudeMdEnabled: false }));
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));

    const result = spawnSync('bash', [fixture.scriptPath, 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: { ...process.env, HOME: fixture.homeRoot, CLAUDE_CONFIG_DIR: configDir },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(configDir, 'CLAUDE.md'))).toEqual(userClaude);
    expect(existsSync(join(configDir, 'CLAUDE-omc.md'))).toBe(false);
    expect(existsSync(join(configDir, '.omc'))).toBe(false);
    expect(result.stdout).toContain('Coordinator note: Skipped CLAUDE.md (claudeMdEnabled is false in .omc-config.json)');
    expect(result.stdout).not.toContain('Coordinator mutated path');
    expect(result.stdout).not.toContain('Coordinator backup');
  });

  for (const scenario of ['missing', 'stale'] as const) {
    it(`fails before local mutation when the committed coordinator is ${scenario}`, () => {
      const fixture = createCommittedPluginFixture();
      const coordinator = join(fixture.pluginRoot, COMMITTED_COORDINATOR);
      if (scenario === 'missing') {
        rmSync(coordinator);
      } else {
        writeFileSync(join(fixture.pluginRoot, 'docs', 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:stale -->\n# stale\n<!-- OMC:END -->\n');
      }

      const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
        cwd: fixture.projectRoot,
        env: { ...process.env, HOME: fixture.homeRoot },
        encoding: 'utf-8',
      });

      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        scenario === 'missing'
          ? 'Active plugin root lacks the required coordinator artifact'
          : 'Coordinator handshake validation failed',
      );
      expect(existsSync(join(fixture.projectRoot, '.claude'))).toBe(false);
    });
  }

  it('uses one active cache root for the coordinator, canonical source, and engine version', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-committed-root-coherence-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const staleRoot = join(cacheBase, '0.0.1');
    const activeRoot = join(cacheBase, '0.0.2');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');
    exportCommittedPlugin(staleRoot);
    exportCommittedPlugin(activeRoot);
    rmSync(join(staleRoot, COMMITTED_COORDINATOR));
    writeFileSync(join(staleRoot, 'docs', 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:stale -->\n# stale root\n<!-- OMC:END -->\n');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(homeRoot, { recursive: true });

    const result = spawnSync('bash', [join(staleRoot, 'scripts', 'setup-claude-md.sh'), 'local'], {
      cwd: projectRoot,
      env: { ...process.env, HOME: homeRoot },
      encoding: 'utf-8',
    });

    const activeDocs = readFileSync(join(activeRoot, 'docs', 'CLAUDE.md'), 'utf-8');
    const activeHandshake = coordinatorHandshake(join(activeRoot, COMMITTED_COORDINATOR));
    expect(result.status).toBe(0);
    const installed = readFileSync(join(projectRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expectInstalledManagedClaudeMd(installed, activeDocs);
    expect(installed).toContain(`<!-- OMC:VERSION:${activeHandshake.engineVersion} -->`);
  });
});


describe('setup-claude-md.sh (issue #3442)', () => {
  it('installs the canonical docs/CLAUDE.md content with OMC markers', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);

    const installedPath = join(fixture.projectRoot, '.claude', 'CLAUDE.md');
    expect(existsSync(installedPath)).toBe(true);

    const installed = readFileSync(installedPath, 'utf-8');
    expect(installed).toContain('<!-- OMC:START -->');
    expect(installed).toContain('<!-- OMC:END -->');
    expect(installed).toContain('<!-- OMC:VERSION:9.9.9 -->');
    expect(installed).toContain('# Canonical CLAUDE');

    const installedSkillPath = join(fixture.projectRoot, '.claude', 'skills', 'wiki', 'SKILL.md');
    expect(existsSync(installedSkillPath)).toBe(true);
    expect(readFileSync(installedSkillPath, 'utf-8')).toContain('# Test OMC Reference');
  });

  it('fails closed when a coordinator reports ok:false with exit status 0', () => {
    const canonical = `<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->
# Canonical CLAUDE
<!-- OMC:END -->
`;
    const fixture = createPluginFixture(canonical);
    const sourceSha256 = createHash('sha256').update(canonical).digest('hex');
    writeFileSync(
      join(fixture.pluginRoot, 'bridge', 'claude-md-coordinator.cjs'),
      `const handshake = { schemaVersion: 1, engineVersion: "9.9.9", sourceSha256: "${sourceSha256}" };
if (process.argv[2] === "--handshake") process.stdout.write(JSON.stringify(handshake));
else process.stdout.write(JSON.stringify({ ok: false, exitCode: 0, error: "rejected" }));
`,
    );

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: { ...process.env, HOME: fixture.homeRoot },
      encoding: 'utf-8',
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('ok/exit disagreement');
    expect(existsSync(join(fixture.projectRoot, '.claude', 'CLAUDE.md'))).toBe(false);
  });

  it('fails closed when the coordinator handshake is malformed', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->
# Canonical CLAUDE
<!-- OMC:END -->
`);
    writeFileSync(
      join(fixture.pluginRoot, 'bridge', 'claude-md-coordinator.cjs'),
      'if (process.argv[2] === "--handshake") process.stdout.write("not json");\n',
    );

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: { ...process.env, HOME: fixture.homeRoot },
      encoding: 'utf-8',
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('Coordinator handshake validation failed');
    expect(existsSync(join(fixture.projectRoot, '.claude'))).toBe(false);
  });

  it('fails closed when the coordinator handshake source hash differs from the canonical file', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->
# Canonical CLAUDE
<!-- OMC:END -->
`);
    writeFileSync(
      join(fixture.pluginRoot, 'bridge', 'claude-md-coordinator.cjs'),
      'if (process.argv[2] === "--handshake") process.stdout.write(JSON.stringify({ schemaVersion: 1, engineVersion: "9.9.9", sourceSha256: "0".repeat(64) }));\n',
    );

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: { ...process.env, HOME: fixture.homeRoot },
      encoding: 'utf-8',
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('Coordinator handshake validation failed');
    expect(existsSync(join(fixture.projectRoot, '.claude'))).toBe(false);
  });

  it('refuses to install a canonical source that lacks OMC markers', () => {
    const fixture = createPluginFixture(`# oh-my-claudecode (OMC) v9.9.9 Summary

This is a summarized CLAUDE.md without markers.
`);

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('missing required OMC markers');
    expect(existsSync(join(fixture.projectRoot, '.claude', 'CLAUDE.md'))).toBe(false);
  });

  it('adds a local git exclude block for .omc artifacts while preserving .omc/skills', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const gitInit = spawnSync('git', ['init'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(gitInit.status).toBe(0);

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);

    const excludePath = join(fixture.projectRoot, '.git', 'info', 'exclude');
    expect(existsSync(excludePath)).toBe(true);

    const excludeContents = readFileSync(excludePath, 'utf-8');
    expect(excludeContents).toContain('# BEGIN OMC local artifacts');
    expect(excludeContents).toContain('!/.omc/');
    expect(excludeContents).toContain('.omc/*');
    expect(excludeContents).toContain('!.omc/skills/');
    expect(excludeContents).toContain('!.omc/skills/**');
    expect(excludeContents).toContain('.omx/');
    expect(excludeContents).toContain('# END OMC local artifacts');
  });

  it('keeps the local git exclude block aligned with the tracked root .gitignore skill exceptions', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const repoGitignore = readFileSync(join(process.cwd(), '.gitignore'), 'utf-8');
    expect(repoGitignore).toContain('!.omc/');
    expect(repoGitignore).toContain('.omc/*');
    expect(repoGitignore).toContain('!.omc/skills/');
    expect(repoGitignore).toContain('!.omc/skills/**');
    expect(repoGitignore).toContain('.omx/');

    const gitInit = spawnSync('git', ['init'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(gitInit.status).toBe(0);

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(result.status).toBe(0);

    const excludePath = join(fixture.projectRoot, '.git', 'info', 'exclude');
    const excludeContents = readFileSync(excludePath, 'utf-8');
    expect(excludeContents).toContain('!/.omc/');
    expect(excludeContents).toContain('.omc/*');
    expect(excludeContents).toContain('!.omc/skills/');
    expect(excludeContents).toContain('!.omc/skills/**');
    expect(excludeContents).toContain('.omx/');
  });

  it('local git exclude block keeps .omc/skills trackable while ignoring sibling .omc artifacts and .omx runtime cache', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const gitInit = spawnSync('git', ['init'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(gitInit.status).toBe(0);

    const seedExclude = join(fixture.projectRoot, '.git', 'info', 'exclude');
    writeFileSync(seedExclude, '.omc/\n');

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(result.status).toBe(0);

    const skillDir = join(fixture.projectRoot, '.omc', 'skills');
    const stateDir = join(fixture.projectRoot, '.omc', 'state');
    const omxStateDir = join(fixture.projectRoot, '.omx', 'state');
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(omxStateDir, { recursive: true });
    writeFileSync(join(skillDir, 'example.md'), 'skill');
    writeFileSync(join(stateDir, 'example.json'), '{}');
    writeFileSync(join(omxStateDir, 'runtime.json'), '{}');

    const skillIgnore = spawnSync('git', ['check-ignore', '-v', '.omc/skills/example.md'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(skillIgnore.status).toBe(0);
    expect(skillIgnore.stdout).toContain('!.omc/skills/**');

    const stateIgnore = spawnSync('git', ['check-ignore', '-v', '.omc/state/example.json'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(stateIgnore.status).toBe(0);
    expect(stateIgnore.stdout).toContain('.omc/*');

    const omxStateIgnore = spawnSync('git', ['check-ignore', '-v', '.omx/state/runtime.json'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(omxStateIgnore.status).toBe(0);
    expect(omxStateIgnore.stdout).toContain('.omx/');

    const status = spawnSync('git', ['status', '--porcelain=v1', '-uall'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(status.status).toBe(0);
    expect(status.stdout).not.toContain('.omx/');
    expect(status.stdout).not.toContain('.omc/state/');
    expect(status.stdout).toContain('.omc/skills/example.md');
  });

  it('updates an existing local git exclude block to ignore .omx runtime cache', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const gitInit = spawnSync('git', ['init'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(gitInit.status).toBe(0);

    const excludePath = join(fixture.projectRoot, '.git', 'info', 'exclude');
    writeFileSync(excludePath, `# BEGIN OMC local artifacts
!/.omc/
.omc/*
!.omc/skills/
!.omc/skills/**
# END OMC local artifacts
`);

    const result = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(result.status).toBe(0);

    const excludeContents = readFileSync(excludePath, 'utf-8');
    expect(excludeContents.match(/# BEGIN OMC local artifacts/g)).toHaveLength(1);
    expect(excludeContents.match(/^\.omx\/$/gm)).toHaveLength(1);
    expect(`${result.stdout}
${result.stderr}`).toContain('Updated OMC git exclude for local OMC/OMX artifacts');
  });

  it('does not duplicate the local git exclude block on repeated local setup runs', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const gitInit = spawnSync('git', ['init'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(gitInit.status).toBe(0);

    const firstRun = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(firstRun.status).toBe(0);

    const secondRun = spawnSync('bash', [fixture.scriptPath, 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
      },
      encoding: 'utf-8',
    });
    expect(secondRun.status).toBe(0);

    const excludeContents = readFileSync(join(fixture.projectRoot, '.git', 'info', 'exclude'), 'utf-8');
    expect(excludeContents.match(/# BEGIN OMC local artifacts/g)).toHaveLength(1);
  });

  it('removes only exact static 583/292-line legacy guides, preserves surrounding bytes, reports a byte-identical backup, and is idempotent', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->
# Canonical CLAUDE
<!-- OMC:END -->
`);
    const targetPath = join(fixture.projectRoot, '.claude', 'CLAUDE.md');
    const before = 'before legacy\r\n';
    const between = 'between legacy\r\n';
    const after = 'after legacy';
    const original = `${before}${LEGACY_583_LINE_GUIDE}${between}${LEGACY_292_LINE_GUIDE}${after}`;
    mkdirSync(join(fixture.projectRoot, '.claude'), { recursive: true });
    writeFileSync(targetPath, original, 'utf-8');

    const env = { ...process.env, HOME: fixture.homeRoot };
    const first = spawnSync('bash', [fixture.scriptPath, 'local'], { cwd: fixture.projectRoot, env, encoding: 'utf-8' });
    expect(first.status).toBe(0);
    const backup = `${first.stdout}\n${first.stderr}`.match(/Coordinator backup: (.+)/)?.[1];
    expect(backup).toBeTruthy();
    expect(readFileSync(backup!, 'utf-8')).toBe(original);

    const installed = readFileSync(targetPath, 'utf-8');
    const preservedUserBytes = `${before}${between}${after}`;
    expect(installed).toContain('<!-- OMC:START -->');
    expect(installed).toContain('<!-- User customizations -->\n' + preservedUserBytes);
    expect(installed).not.toContain(LEGACY_583_LINE_GUIDE);
    expect(installed).not.toContain(LEGACY_292_LINE_GUIDE);

    const second = spawnSync('bash', [fixture.scriptPath, 'local'], { cwd: fixture.projectRoot, env, encoding: 'utf-8' });
    expect(second.status).toBe(0);
    expect(readFileSync(targetPath, 'utf-8')).toBe(installed);
  });

  it('uses CLAUDE_CONFIG_DIR and skips the wiki fallback when the OMC plugin is active', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(join(configDir, 'hooks'), { recursive: true });
    writeFileSync(join(configDir, 'hooks', 'keyword-detector.sh'), 'legacy');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode@omc': true },
    }));

    const result = spawnSync('bash', [fixture.scriptPath, 'global'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(existsSync(join(configDir, 'CLAUDE.md'))).toBe(true);
    const installedSkillPath = join(configDir, 'skills', 'wiki', 'SKILL.md');
    expect(existsSync(installedSkillPath)).toBe(false);
    expect(existsSync(join(configDir, 'hooks', 'keyword-detector.sh'))).toBe(true);
    expect(`${result.stdout}\n${result.stderr}`).toContain('Plugin verified');
    expect(`${result.stdout}\n${result.stderr}`).toContain('Preserved unverified legacy hook');

    mkdirSync(join(configDir, 'skills', 'wiki'), { recursive: true });
    writeFileSync(installedSkillPath, '# User-managed wiki skill\n');
    const rerun = spawnSync('bash', [fixture.scriptPath, 'global'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(rerun.status).toBe(0);
    expect(readFileSync(installedSkillPath, 'utf-8')).toBe('# User-managed wiki skill\n');
  });

  it('installs the wiki fallback when the OMC plugin is explicitly disabled', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);
    const configDir = join(fixture.homeRoot, '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode@omc': false },
    }));

    const result = spawnSync('bash', [fixture.scriptPath, 'global'], {
      cwd: fixture.projectRoot,
      env: { ...process.env, HOME: fixture.homeRoot },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(configDir, 'skills', 'wiki', 'SKILL.md'), 'utf-8'))
      .toBe(readFileSync(join(fixture.pluginRoot, 'skills', 'wiki', 'SKILL.md'), 'utf-8'));
  });

  // A plugin-disabled global run over a wiki skill that an earlier OMC install left behind. The marker is written with CRLF
  // line endings, as a Windows checkout writes it; the digests must still be read from it.
  function runDisabledPluginWikiRerun(installedSkill: string, digestedSkill: string) {
    const fixture = createPluginFixture(`<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.9 -->\n\n# Canonical CLAUDE\nUse the real docs file.\n<!-- OMC:END -->\n`);
    const configDir = join(fixture.homeRoot, '.claude');
    const skillDir = join(configDir, 'skills', 'wiki');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode@omc': false },
    }));
    writeFileSync(join(skillDir, 'SKILL.md'), installedSkill);
    writeFileSync(join(skillDir, '.omc-managed'), `omc-managed\r\n${createHash('sha256').update(digestedSkill).digest('hex')}  SKILL.md\r\n`);

    const result = spawnSync('bash', [fixture.scriptPath, 'global'], {
      cwd: fixture.projectRoot,
      env: { ...process.env, HOME: fixture.homeRoot, CLAUDE_CONFIG_DIR: configDir },
      encoding: 'utf-8',
    });
    return {
      result,
      output: `${result.stdout}\n${result.stderr}`,
      skill: readFileSync(join(skillDir, 'SKILL.md'), 'utf-8'),
      bundled: readFileSync(join(fixture.pluginRoot, 'skills', 'wiki', 'SKILL.md'), 'utf-8'),
    };
  }

  it('updates an unedited OMC wiki skill whose CRLF marker records its digest', () => {
    const previous = '# Previous OMC wiki skill\n';
    const { result, output, skill, bundled } = runDisabledPluginWikiRerun(previous, previous);

    expect(result.status).toBe(0);
    expect(output).not.toContain('has user edits');
    expect(skill).toBe(bundled);
  });

  it('keeps an edited wiki skill whose CRLF marker records a different digest', () => {
    const { result, output, skill } = runDisabledPluginWikiRerun('# Edited wiki skill\n', '# Previous OMC wiki skill\n');

    expect(result.status).toBe(0);
    expect(output).toContain('has user edits');
    expect(skill).toBe('# Edited wiki skill\n');
  });

  it('does not warn for third-party-only settings hooks', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({
        plugins: ['oh-my-claudecode'],
        hooks: {
          Stop: [
            {
              matcher: '',
              hooks: [{ type: 'command', command: 'node /opt/vendor/hooks/third-party-stop.js' }],
            },
          ],
        },
      }),
    );

    const result = spawnSync('bash', [fixture.scriptPath, 'global'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toContain('legacy OMC hook entries');
  });

  it('warns when settings hooks reference a legacy OMC hook command', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({
        plugins: ['oh-my-claudecode'],
        hooks: {
          UserPromptSubmit: [
            {
              matcher: '',
              hooks: [{ type: 'command', command: '$HOME/.claude/hooks/keyword-detector.sh' }],
            },
          ],
        },
      }),
    );

    const result = spawnSync('bash', [fixture.scriptPath, 'global'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('legacy OMC hook entries');
  });

  it('does not advise deleting the whole hooks section when hooks are mixed', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({
        plugins: ['oh-my-claudecode'],
        hooks: {
          Stop: [
            {
              matcher: '',
              hooks: [
                { type: 'command', command: 'node /opt/vendor/hooks/third-party-stop.js' },
                { type: 'command', command: '$HOME/.claude/hooks/session-start.sh' },
              ],
            },
          ],
        },
      }),
    );

    const result = spawnSync('bash', [fixture.scriptPath, 'global'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).toBe(0);
    expect(output).toContain('legacy OMC hook entries');
    expect(output).not.toContain('Remove the "hooks" section');
    expect(output).toContain('third-party hook entries can remain');
  });

  it('overwrites an existing global CLAUDE.md by default when preserve mode is not requested', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '# User CLAUDE\nKeep my base config.\n');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));

    const result = spawnSync('bash', [fixture.scriptPath, 'global'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);

    const baseClaude = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
    expect(baseClaude).toContain('<!-- OMC:START -->');
    expect(baseClaude).toContain('<!-- OMC:END -->');
    expect(baseClaude).toContain('<!-- User customizations -->');
    expect(baseClaude).toContain('# User CLAUDE');
    expect(existsSync(join(configDir, 'CLAUDE-omc.md'))).toBe(false);
  });

  it('preserves an existing global CLAUDE.md when preserve mode is explicitly requested', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '# User CLAUDE\nKeep my base config.\n');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));

    const result = spawnSync('bash', [fixture.scriptPath, 'global', 'preserve'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);

    const baseClaude = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
    const companionClaude = readFileSync(join(configDir, 'CLAUDE-omc.md'), 'utf-8');

    expect(baseClaude).toContain('# User CLAUDE');
    expect(baseClaude).toContain('Keep my base config.');
    expect(baseClaude).toContain('<!-- OMC:IMPORT:START -->');
    expect(baseClaude).toContain('@CLAUDE-omc.md');
    expect(baseClaude).toContain('<!-- OMC:IMPORT:END -->');
    expect(baseClaude).not.toContain('<!-- OMC:START -->');

    expect(companionClaude).toContain('<!-- OMC:START -->');
    expect(companionClaude).toContain('<!-- OMC:END -->');
    expect(companionClaude).toContain('<!-- OMC:VERSION:9.9.9 -->');
    expect(companionClaude).toContain('# Canonical CLAUDE');
  });

  describe('claudeMdEnabled opt-out', () => {
    const CANONICAL = `<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`;
    const USER_CLAUDE = '# User CLAUDE\nKeep my base config.\n';

    function runSetup(args: string[], options: { claudeMdEnabled?: boolean; userClaude?: boolean } = {}) {
      const fixture = createPluginFixture(CANONICAL);
      const configDir = join(fixture.homeRoot, 'custom-profile');
      mkdirSync(configDir, { recursive: true });
      if (options.userClaude) writeFileSync(join(configDir, 'CLAUDE.md'), USER_CLAUDE);
      writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));
      if (options.claudeMdEnabled !== undefined) {
        writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ claudeMdEnabled: options.claudeMdEnabled }));
      }
      const result = spawnSync('bash', [fixture.scriptPath, ...args], {
        cwd: fixture.projectRoot,
        env: { ...process.env, HOME: fixture.homeRoot, CLAUDE_CONFIG_DIR: configDir },
        encoding: 'utf-8',
      });
      return { fixture, configDir, result };
    }

    for (const args of [['global'], ['global', 'overwrite'], ['global', 'preserve']]) {
      it(`leaves the global CLAUDE.md untouched and logs a skip when disabled (${args.join(' ')})`, () => {
        const { configDir, result } = runSetup(args, { claudeMdEnabled: false, userClaude: true });

        expect(result.status).toBe(0);
        expect(readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8')).toBe(USER_CLAUDE);
        expect(existsSync(join(configDir, 'CLAUDE-omc.md'))).toBe(false);
        expect(result.stdout).toContain('Coordinator note: Skipped CLAUDE.md (claudeMdEnabled is false in .omc-config.json)');
      });
    }

    it('does not create a global CLAUDE.md when disabled and none exists', () => {
      const { configDir, result } = runSetup(['global'], { claudeMdEnabled: false });

      expect(result.status).toBe(0);
      expect(existsSync(join(configDir, 'CLAUDE.md'))).toBe(false);
      expect(existsSync(join(configDir, 'CLAUDE-omc.md'))).toBe(false);
    });

    for (const enabled of [undefined, true]) {
      it(`merges into the global CLAUDE.md as before when claudeMdEnabled is ${enabled === undefined ? 'absent' : 'true'}`, () => {
        const { configDir, result } = runSetup(['global'], { claudeMdEnabled: enabled, userClaude: true });

        expect(result.status).toBe(0);
        const baseClaude = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
        expect(baseClaude).toContain('<!-- OMC:START -->');
        expect(baseClaude).toContain('# User CLAUDE');
        expect(result.stdout).not.toContain('Coordinator note');
      });
    }

    it('still writes the project-scoped CLAUDE.md in local mode when disabled', () => {
      const { fixture, configDir, result } = runSetup(['local'], { claudeMdEnabled: false });

      expect(result.status).toBe(0);
      expect(readFileSync(join(fixture.projectRoot, '.claude', 'CLAUDE.md'), 'utf-8')).toContain('# Canonical CLAUDE');
      expect(existsSync(join(configDir, 'CLAUDE.md'))).toBe(false);
    });
  });

  it('updates the preserved companion file idempotently without duplicating the managed import block', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '# User CLAUDE\nKeep my base config.\n');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));

    const env = {
      ...process.env,
      HOME: fixture.homeRoot,
      CLAUDE_CONFIG_DIR: configDir,
    };

    const first = spawnSync('bash', [fixture.scriptPath, 'global', 'preserve'], {
      cwd: fixture.projectRoot,
      env,
      encoding: 'utf-8',
    });
    expect(first.status).toBe(0);

    const second = spawnSync('bash', [fixture.scriptPath, 'global', 'preserve'], {
      cwd: fixture.projectRoot,
      env,
      encoding: 'utf-8',
    });
    expect(second.status).toBe(0);

    const baseClaude = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
    expect(baseClaude.match(/<!-- OMC:IMPORT:START -->/g)).toHaveLength(1);
    expect(baseClaude.match(/@CLAUDE-omc\.md/g)).toHaveLength(1);
    expect(readFileSync(join(configDir, 'CLAUDE-omc.md'), 'utf-8')).toContain('<!-- OMC:VERSION:9.9.9 -->');
  });

  it('cleans up orphaned companion file when switching from preserve to overwrite mode', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '# User CLAUDE\nKeep my base config.\n');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));

    const env = {
      ...process.env,
      HOME: fixture.homeRoot,
      CLAUDE_CONFIG_DIR: configDir,
    };

    // Run 1: preserve mode — creates companion + import block
    const first = spawnSync('bash', [fixture.scriptPath, 'global', 'preserve'], {
      cwd: fixture.projectRoot,
      env,
      encoding: 'utf-8',
    });
    expect(first.status).toBe(0);
    expect(existsSync(join(configDir, 'CLAUDE-omc.md'))).toBe(true);
    expect(readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8')).toContain('<!-- OMC:IMPORT:START -->');

    // Run 2: overwrite mode (default) — must clean up companion and import block
    const second = spawnSync('bash', [fixture.scriptPath, 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env,
      encoding: 'utf-8',
    });
    expect(second.status).toBe(0);

    // Companion file must be removed
    expect(existsSync(join(configDir, 'CLAUDE-omc.md'))).toBe(false);

    // CLAUDE.md must have OMC markers inline, not an import block
    const baseClaude = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
    expect(baseClaude).toContain('<!-- OMC:START -->');
    expect(baseClaude).toContain('<!-- OMC:END -->');
    expect(baseClaude).not.toContain('<!-- OMC:IMPORT:START -->');
    expect(baseClaude).not.toContain('@CLAUDE-omc.md');

    // User content should be preserved
    expect(baseClaude).toContain('# User CLAUDE');
  });

  it('refuses preserve mode when the companion path is a symlink', () => {
    const fixture = createPluginFixture(`<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->

# Canonical CLAUDE
Use the real docs file.
<!-- OMC:END -->
`);

    const configDir = join(fixture.homeRoot, 'custom-profile');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE.md'), '# User CLAUDE\nKeep my base config.\n');
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));

    const realTarget = join(fixture.homeRoot, 'outside-target.md');
    writeFileSync(realTarget, 'outside target');
    symlinkSync(realTarget, join(configDir, 'CLAUDE-omc.md'));

    const result = spawnSync('bash', [fixture.scriptPath, 'global', 'preserve'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('Refusing symlink');
    expect(readFileSync(realTarget, 'utf-8')).toBe('outside target');
  });
});

describe('setup-claude-md.sh stale CLAUDE_PLUGIN_ROOT resolution', () => {
  it('does not prefer a newer cache directory when it is missing required plugin assets', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-stale-invalid-newer-cache-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldVersion = join(cacheBase, '4.8.2');
    const newerInvalid = join(cacheBase, '4.9.0');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');

    mkdirSync(join(oldVersion, 'scripts'), { recursive: true });
    mkdirSync(join(oldVersion, 'docs'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(oldVersion, 'scripts', 'setup-claude-md.sh'));
    mkdirSync(join(oldVersion, 'scripts', 'lib'), { recursive: true });
    copyFileSync(CONFIG_DIR_HELPER, join(oldVersion, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(
      join(oldVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.8.2 -->\n\n# Old Version\n<!-- OMC:END -->\n`,
    );
    buildCoordinatorFixture(oldVersion, readFileSync(join(oldVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.8.2');

    // Newer directory exists but is missing docs/CLAUDE.md
    mkdirSync(newerInvalid, { recursive: true });

    mkdirSync(join(homeRoot, '.claude', 'plugins'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        'oh-my-claudecode@omc': [
          {
            installPath: oldVersion,
            version: '4.8.2',
          },
        ],
      }),
    );

    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(join(homeRoot, '.claude'), { recursive: true });
    writeFileSync(join(homeRoot, '.claude', 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));

    const result = spawnSync('bash', [join(oldVersion, 'scripts', 'setup-claude-md.sh'), 'local'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: homeRoot,
        CLAUDE_CONFIG_DIR: join(homeRoot, '.claude'),
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);

    const installed = readFileSync(join(projectRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('<!-- OMC:VERSION:4.8.2 -->');
    expect(installed).toContain('# Old Version');
  });

  it('ignores non-semver cache directories when selecting latest fallback version', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-stale-ignore-non-semver-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldVersion = join(cacheBase, '4.8.2');
    const newVersion = join(cacheBase, '4.9.0');
    const suffixedInvalid = join(cacheBase, '4.10.0.tmp');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');

    mkdirSync(join(oldVersion, 'scripts'), { recursive: true });
    mkdirSync(join(oldVersion, 'docs'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(oldVersion, 'scripts', 'setup-claude-md.sh'));
    mkdirSync(join(oldVersion, 'scripts', 'lib'), { recursive: true });
    copyFileSync(CONFIG_DIR_HELPER, join(oldVersion, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(join(oldVersion, 'docs', 'CLAUDE.md'), `<!-- OMC:START -->\n<!-- OMC:VERSION:4.8.2 -->\n# Old\n<!-- OMC:END -->\n`);
    buildCoordinatorFixture(oldVersion, readFileSync(join(oldVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.8.2');

    mkdirSync(join(newVersion, 'docs'), { recursive: true });
    writeFileSync(join(newVersion, 'docs', 'CLAUDE.md'), `<!-- OMC:START -->\n<!-- OMC:VERSION:4.9.0 -->\n# New\n<!-- OMC:END -->\n`);
    installSetupSurface(newVersion);
    buildCoordinatorFixture(newVersion, readFileSync(join(newVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.9.0');

    // Should be ignored by strict semver selection.
    mkdirSync(suffixedInvalid, { recursive: true });
    writeFileSync(join(suffixedInvalid, 'junk.txt'), 'not a plugin root');

    mkdirSync(join(homeRoot, '.claude'), { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(homeRoot, '.claude', 'settings.json'), JSON.stringify({ plugins: ['oh-my-claudecode'] }));

    // No installed_plugins.json => fallback scan path
    const result = spawnSync('bash', [join(oldVersion, 'scripts', 'setup-claude-md.sh'), 'local'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: homeRoot,
        CLAUDE_CONFIG_DIR: join(homeRoot, '.claude'),
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);

    const installed = readFileSync(join(projectRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('<!-- OMC:VERSION:4.9.0 -->');
    expect(installed).not.toContain('4.10.0.tmp');
  });

  it('prefers newer cache version when installed_plugins.json points to an existing but stale older version', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-stale-json-old-version-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldVersion = join(cacheBase, '4.8.2');
    const newVersion = join(cacheBase, '4.9.0');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');

    // Script runs from old version path
    mkdirSync(join(oldVersion, 'scripts'), { recursive: true });
    mkdirSync(join(oldVersion, 'docs'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(oldVersion, 'scripts', 'setup-claude-md.sh'));
    mkdirSync(join(oldVersion, 'scripts', 'lib'), { recursive: true });
    copyFileSync(CONFIG_DIR_HELPER, join(oldVersion, 'scripts', 'lib', 'config-dir.sh'));
    const staleMutationSentinel = join(root, 'stale-launcher-mutated');
    const oldSetupPath = join(oldVersion, 'scripts', 'setup-claude-md.sh');
    writeFileSync(
      oldSetupPath,
      readFileSync(oldSetupPath, 'utf-8').replace(
        'ensure_local_omc_git_exclude() {',
        `ensure_local_omc_git_exclude() { touch "${staleMutationSentinel}";`,
      ),
    );
    writeFileSync(
      join(oldVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.8.2 -->\n\n# Old Version\n<!-- OMC:END -->\n`,
    );
    buildCoordinatorFixture(oldVersion, readFileSync(join(oldVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.8.2');

    // Newer cache version exists
    mkdirSync(join(newVersion, 'docs'), { recursive: true });
    writeFileSync(
      join(newVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.9.0 -->\n\n# New Version\n<!-- OMC:END -->\n`,
    );
    installSetupSurface(newVersion);
    buildCoordinatorFixture(newVersion, readFileSync(join(newVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.9.0');

    // installed_plugins.json still points at the old but existing path
    mkdirSync(join(homeRoot, '.claude', 'plugins'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        'oh-my-claudecode@omc': [
          {
            installPath: oldVersion,
            version: '4.8.2',
          },
        ],
      }),
    );

    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(join(homeRoot, '.claude'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'settings.json'),
      JSON.stringify({ plugins: ['oh-my-claudecode'] }),
    );

    const result = spawnSync(
      'bash',
      [join(oldVersion, 'scripts', 'setup-claude-md.sh'), 'local'],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          HOME: homeRoot,
          CLAUDE_CONFIG_DIR: join(homeRoot, '.claude'),
        },
        encoding: 'utf-8',
      },
    );

    expect(result.status).toBe(0);

    const installed = readFileSync(join(projectRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('<!-- OMC:VERSION:4.9.0 -->');
    expect(installed).toContain('# New Version');
    expect(installed).not.toContain('<!-- OMC:VERSION:4.8.2 -->');
    expect(existsSync(staleMutationSentinel)).toBe(false);
  });

  it('uses docs/CLAUDE.md from the active version in installed_plugins.json, not the stale script location', () => {
    // Simulate: script lives at old version (4.8.2), but installed_plugins.json points to new version (4.9.0)
    const root = mkdtempSync(join(tmpdir(), 'omc-stale-root-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldVersion = join(cacheBase, '4.8.2');
    const newVersion = join(cacheBase, '4.9.0');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');

    // Create old version (where the script will be copied)
    mkdirSync(join(oldVersion, 'scripts'), { recursive: true });
    mkdirSync(join(oldVersion, 'docs'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(oldVersion, 'scripts', 'setup-claude-md.sh'));
    mkdirSync(join(oldVersion, 'scripts', 'lib'), { recursive: true });
    copyFileSync(CONFIG_DIR_HELPER, join(oldVersion, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(
      join(oldVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.8.2 -->\n\n# Old Version\n<!-- OMC:END -->\n`,
    );
    buildCoordinatorFixture(oldVersion, readFileSync(join(oldVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.8.2');

    // Create new version (the active one)
    mkdirSync(join(newVersion, 'docs'), { recursive: true });
    writeFileSync(
      join(newVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.9.0 -->\n\n# New Version\n<!-- OMC:END -->\n`,
    );
    installSetupSurface(newVersion);
    buildCoordinatorFixture(newVersion, readFileSync(join(newVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.9.0');

    // Create installed_plugins.json pointing to the new version
    mkdirSync(join(homeRoot, '.claude', 'plugins'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        'oh-my-claudecode@omc': [
          {
            installPath: newVersion,
            version: '4.9.0',
          },
        ],
      }),
    );

    // Create project dir and settings.json (needed for plugin verification)
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(join(homeRoot, '.claude'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'settings.json'),
      JSON.stringify({ plugins: ['oh-my-claudecode'] }),
    );

    // Run the OLD version's script — it should resolve to the NEW version's docs/CLAUDE.md
    const result = spawnSync(
      'bash',
      [join(oldVersion, 'scripts', 'setup-claude-md.sh'), 'local'],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          HOME: homeRoot,
          CLAUDE_CONFIG_DIR: join(homeRoot, '.claude'),
        },
        encoding: 'utf-8',
      },
    );

    expect(result.status).toBe(0);

    const installed = readFileSync(join(projectRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    // Should contain the NEW version, not the old one
    expect(installed).toContain('<!-- OMC:VERSION:4.9.0 -->');
    expect(installed).toContain('# New Version');
    expect(installed).not.toContain('<!-- OMC:VERSION:4.8.2 -->');
  });

  it('uses docs/CLAUDE.md from the active version when installed_plugins.json wraps plugins under a plugins key', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-stale-wrapped-root-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldVersion = join(cacheBase, '4.8.2');
    const newVersion = join(cacheBase, '4.9.0');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');

    mkdirSync(join(oldVersion, 'scripts'), { recursive: true });
    mkdirSync(join(oldVersion, 'docs'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(oldVersion, 'scripts', 'setup-claude-md.sh'));
    mkdirSync(join(oldVersion, 'scripts', 'lib'), { recursive: true });
    copyFileSync(CONFIG_DIR_HELPER, join(oldVersion, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(
      join(oldVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.8.2 -->\n\n# Old Version\n<!-- OMC:END -->\n`,
    );
    buildCoordinatorFixture(oldVersion, readFileSync(join(oldVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.8.2');

    mkdirSync(join(newVersion, 'docs'), { recursive: true });
    writeFileSync(
      join(newVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.9.0 -->\n\n# New Version\n<!-- OMC:END -->\n`,
    );
    installSetupSurface(newVersion);
    buildCoordinatorFixture(newVersion, readFileSync(join(newVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.9.0');

    mkdirSync(join(homeRoot, '.claude', 'plugins'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        plugins: {
          'oh-my-claudecode@omc': [
            {
              installPath: newVersion,
              version: '4.9.0',
            },
          ],
        },
      }),
    );

    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(join(homeRoot, '.claude'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'settings.json'),
      JSON.stringify({ plugins: ['oh-my-claudecode'] }),
    );

    const result = spawnSync(
      'bash',
      [join(oldVersion, 'scripts', 'setup-claude-md.sh'), 'local'],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          HOME: homeRoot,
          CLAUDE_CONFIG_DIR: join(homeRoot, '.claude'),
        },
        encoding: 'utf-8',
      },
    );

    expect(result.status).toBe(0);

    const installed = readFileSync(join(projectRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('<!-- OMC:VERSION:4.9.0 -->');
    expect(installed).toContain('# New Version');
    expect(installed).not.toContain('<!-- OMC:VERSION:4.8.2 -->');
  });

  it('falls back to scanning cache for latest version when installed_plugins.json is unavailable', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-stale-fallback-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldVersion = join(cacheBase, '4.8.2');
    const newVersion = join(cacheBase, '4.9.0');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');

    // Create old version (where the script lives)
    mkdirSync(join(oldVersion, 'scripts'), { recursive: true });
    mkdirSync(join(oldVersion, 'docs'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(oldVersion, 'scripts', 'setup-claude-md.sh'));
    mkdirSync(join(oldVersion, 'scripts', 'lib'), { recursive: true });
    copyFileSync(CONFIG_DIR_HELPER, join(oldVersion, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(
      join(oldVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.8.2 -->\n\n# Old\n<!-- OMC:END -->\n`,
    );
    buildCoordinatorFixture(oldVersion, readFileSync(join(oldVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.8.2');

    // Create new version (no installed_plugins.json, relies on cache scan)
    mkdirSync(join(newVersion, 'docs'), { recursive: true });
    writeFileSync(
      join(newVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.9.0 -->\n\n# New\n<!-- OMC:END -->\n`,
    );
    installSetupSurface(newVersion);
    buildCoordinatorFixture(newVersion, readFileSync(join(newVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.9.0');

    // No installed_plugins.json — fallback to cache scan
    mkdirSync(join(homeRoot, '.claude'), { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'settings.json'),
      JSON.stringify({ plugins: ['oh-my-claudecode'] }),
    );

    const result = spawnSync(
      'bash',
      [join(oldVersion, 'scripts', 'setup-claude-md.sh'), 'local'],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          HOME: homeRoot,
          CLAUDE_CONFIG_DIR: join(homeRoot, '.claude'),
        },
        encoding: 'utf-8',
      },
    );

    expect(result.status).toBe(0);

    const installed = readFileSync(join(projectRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('<!-- OMC:VERSION:4.9.0 -->');
    expect(installed).not.toContain('<!-- OMC:VERSION:4.8.2 -->');
  });
  it('succeeds when the launcher path is a repair-plugin-cache compat symlink to the latest version (issue #3980)', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-3980-symlink-launcher-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldVersion = join(cacheBase, '4.8.2');
    const newVersion = join(cacheBase, '4.9.0');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');

    // Real latest version dir with the full setup surface.
    mkdirSync(join(newVersion, 'docs'), { recursive: true });
    writeFileSync(
      join(newVersion, 'docs', 'CLAUDE.md'),
      `<!-- OMC:START -->\n<!-- OMC:VERSION:4.9.0 -->\n\n# New\n<!-- OMC:END -->\n`,
    );
    installSetupSurface(newVersion);
    buildCoordinatorFixture(newVersion, readFileSync(join(newVersion, 'docs', 'CLAUDE.md'), 'utf-8'), '4.9.0');

    // Post-repair state: repair-plugin-cache.mjs replaces the stale version
    // dir with a symlink fallback to the latest version.
    symlinkSync('4.9.0', oldVersion, 'dir');

    // Registry still records the compat path, as left by the repair.
    mkdirSync(join(homeRoot, '.claude', 'plugins'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        'oh-my-claudecode@omc': [
          {
            installPath: oldVersion,
            version: '4.8.2',
          },
        ],
      }),
    );

    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(join(homeRoot, '.claude'), { recursive: true });
    writeFileSync(
      join(homeRoot, '.claude', 'settings.json'),
      JSON.stringify({ plugins: ['oh-my-claudecode'] }),
    );

    // Launch through the symlinked compat path, like a session whose plugin
    // root is the stale version dir after cache repair.
    const result = spawnSync(
      'bash',
      [join(oldVersion, 'scripts', 'setup-claude-md.sh'), 'local'],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          HOME: homeRoot,
          CLAUDE_CONFIG_DIR: join(homeRoot, '.claude'),
        },
        encoding: 'utf-8',
      },
    );

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('must not be a symbolic link');

    const installed = readFileSync(join(projectRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('<!-- OMC:VERSION:4.9.0 -->');
    expect(installed).not.toContain('<!-- OMC:VERSION:4.8.2 -->');
  });
describe('setup-claude-md.sh Volta shim + re-exec loop regression (issue #3743)', () => {
  // Reporter topology: the script runs from a non-cache checkout whose cache
  // base holds no valid semver sibling, installed_plugins.json records an
  // installPath in a different string grammar (Windows-style on Git Bash;
  // double-slash here on POSIX), and a version-manager shim truncated the old
  // multiline `node -e` program so `latest` resolved empty.
  function createIssue3743Fixture() {
    const root = mkdtempSync(join(tmpdir(), 'omc-3743-volta-'));
    tempRoots.push(root);

    const cacheBase = join(root, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');
    const checkoutRoot = join(root, 'checkout', 'oh-my-claudecode');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(join(homeRoot, '.claude', 'plugins'), { recursive: true });

    const canonical = `<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->
# Issue 3743 fixture
<!-- OMC:END -->
`;
    // Checkout copy: script location with NO semver siblings (latest == "").
    mkdirSync(join(checkoutRoot, 'docs'), { recursive: true });
    mkdirSync(join(checkoutRoot, 'scripts', 'lib'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(checkoutRoot, 'scripts', 'setup-claude-md.sh'));
    copyFileSync(CONFIG_DIR_HELPER, join(checkoutRoot, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(join(checkoutRoot, 'docs', 'CLAUDE.md'), canonical);
    buildCoordinatorFixture(checkoutRoot, canonical);

    return { root, cacheBase, projectRoot, homeRoot, checkoutRoot };
  }

  function writeInstalledPlugins(homeRoot: string, installPath: string) {
    writeFileSync(
      join(homeRoot, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'oh-my-claudecode@omc': [{ installPath, version: '9.9.9' }] } }),
    );
  }

  function createVoltaShim(root: string) {
    const shimDir = join(root, 'volta-shim');
    mkdirSync(shimDir);
    const shim = join(shimDir, 'node');
    writeFileSync(
      shim,
      [
        '#!/usr/bin/env bash',
        '# Issue #3743 repro: version-manager shims can truncate `-e` args at',
        '# the first newline; the truncated program runs empty and exits 0.',
        'args=()',
        'prev=""',
        'for a in "$@"; do',
        '  if [ "$prev" = "-e" ]; then',
        `    a="\${a%%\$'\\n'*}"`,
        '  fi',
        '  args+=("$a")',
        '  prev="$a"',
        'done',
        `exec ${JSON.stringify(process.execPath)} "\${args[@]}"`,
        '',
      ].join('\n'),
    );
    spawnSync('chmod', ['+x', shim]);
    return shimDir;
  }

  it('terminates when installPath grammar differs but resolves to the same root', () => {
    const fixture = createIssue3743Fixture();
    // Double-slash variant of the checkout root: same physical directory,
    // never string-equal — the Windows-vs-MSYS stand-in on POSIX.
    const grammarMismatched = `${fixture.root}//checkout/oh-my-claudecode//`;
    writeInstalledPlugins(fixture.homeRoot, grammarMismatched);

    const result = spawnSync('bash', [join(fixture.checkoutRoot, 'scripts', 'setup-claude-md.sh'), 'local'], {
      cwd: fixture.projectRoot,
      env: { ...process.env, HOME: fixture.homeRoot, CLAUDE_CONFIG_DIR: join(fixture.homeRoot, '.claude') },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(readFileSync(join(fixture.projectRoot, '.claude', 'CLAUDE.md'), 'utf-8')).toContain('9.9.9');
  });

  it('aborts with a loop error instead of re-execing forever when depth exceeds the bound', () => {
    const fixture = createIssue3743Fixture();
    // Distinct valid roots force re-exec; seeded depth trips the guard.
    const activeRoot = fixture.checkoutRoot;
    const mirrorRoot = join(fixture.root, 'mirror-root');
    const canonicalMirror = `<!-- OMC:START -->
<!-- OMC:VERSION:9.9.9 -->
# Issue 3743 mirror
<!-- OMC:END -->
`;
    mkdirSync(join(mirrorRoot, 'docs'), { recursive: true });
    mkdirSync(join(mirrorRoot, 'scripts', 'lib'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(mirrorRoot, 'scripts', 'setup-claude-md.sh'));
    copyFileSync(CONFIG_DIR_HELPER, join(mirrorRoot, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(join(mirrorRoot, 'docs', 'CLAUDE.md'), canonicalMirror);
    buildCoordinatorFixture(mirrorRoot, canonicalMirror);
    writeInstalledPlugins(fixture.homeRoot, mirrorRoot);

    const result = spawnSync(
      'bash',
      [join(activeRoot, 'scripts', 'setup-claude-md.sh'), 'local'],
      {
        cwd: fixture.projectRoot,
        env: {
          ...process.env,
          HOME: fixture.homeRoot,
          CLAUDE_CONFIG_DIR: join(fixture.homeRoot, '.claude'),
          OMC_SETUP_REEXEC_DEPTH: '2',
        },
        encoding: 'utf-8',
        timeout: 10_000,
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('setup re-exec loop detected');
  });

  it('resolves the newest version even when the node shim truncates multiline -e args', () => {
    const fixture = createIssue3743Fixture();
    const shimDir = createVoltaShim(fixture.root);
    // Build a valid semver sibling so version selection runs through the shim.
    const newerRoot = join(fixture.cacheBase, '9.9.10');
    const canonicalNew = `<!-- OMC:START -->
<!-- OMC:VERSION:9.9.10 -->
# Issue 3743 newer
<!-- OMC:END -->
`;
    mkdirSync(join(newerRoot, 'docs'), { recursive: true });
    mkdirSync(join(newerRoot, 'scripts', 'lib'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(newerRoot, 'scripts', 'setup-claude-md.sh'));
    copyFileSync(CONFIG_DIR_HELPER, join(newerRoot, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(join(newerRoot, 'docs', 'CLAUDE.md'), canonicalNew);
    buildCoordinatorFixture(newerRoot, canonicalNew, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, join(fixture.cacheBase, '9.9.10'));

    const result = spawnSync('bash', [join(fixture.checkoutRoot, 'scripts', 'setup-claude-md.sh'), 'local'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: join(fixture.homeRoot, '.claude'),
        PATH: `${shimDir}:${process.env.PATH}`,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(fixture.projectRoot, '.claude', 'CLAUDE.md'), 'utf-8')).toContain('9.9.10');
  });

  it('binds the repair to the doctor root outside the plugin cache instead of a registered cache install', () => {
    const fixture = createIssue3743Fixture();
    const registered = join(fixture.cacheBase, '9.9.8');
    const canonicalOld = `<!-- OMC:START -->
<!-- OMC:VERSION:9.9.8 -->
# Issue 3743 registered cache
<!-- OMC:END -->
`;
    mkdirSync(join(registered, 'docs'), { recursive: true });
    mkdirSync(join(registered, 'scripts', 'lib'), { recursive: true });
    copyFileSync(SETUP_SCRIPT, join(registered, 'scripts', 'setup-claude-md.sh'));
    copyFileSync(CONFIG_DIR_HELPER, join(registered, 'scripts', 'lib', 'config-dir.sh'));
    writeFileSync(join(registered, 'docs', 'CLAUDE.md'), canonicalOld);
    buildCoordinatorFixture(registered, canonicalOld, '9.9.8');
    writeInstalledPlugins(fixture.homeRoot, registered);

    const result = spawnSync('bash', [join(fixture.checkoutRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: join(fixture.homeRoot, '.claude'),
        OMC_SETUP_DOCTOR_ROOT: fixture.checkoutRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    const installed = readFileSync(join(fixture.homeRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('9.9.9');
    expect(installed).not.toContain('9.9.8');
  });

  it('refuses an incomplete doctor root before touching CLAUDE.md or its companion', () => {
    const fixture = createIssue3743Fixture();
    const registered = join(fixture.cacheBase, '9.9.8');
    const canonical = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.8 -->\n# Registered cache\n<!-- OMC:END -->\n`;
    mkdirSync(join(registered, 'docs'), { recursive: true });
    installSetupSurface(registered);
    writeFileSync(join(registered, 'docs', 'CLAUDE.md'), canonical);
    buildCoordinatorFixture(registered, canonical, '9.9.8');
    writeInstalledPlugins(fixture.homeRoot, registered);

    const incomplete = join(fixture.root, 'incomplete-doctor');
    mkdirSync(join(incomplete, 'docs'), { recursive: true });
    writeFileSync(join(incomplete, 'docs', 'CLAUDE.md'), canonical);

    const configDir = join(fixture.homeRoot, '.claude');
    const claudeMd = join(configDir, 'CLAUDE.md');
    const companion = join(configDir, 'CLAUDE-omc.md');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(claudeMd, 'keep me\n');
    writeFileSync(companion, 'keep companion\n');

    const result = spawnSync('bash', [join(fixture.checkoutRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: incomplete,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Doctor plugin root is not a complete OMC plugin install');
    expect(readFileSync(claudeMd, 'utf-8')).toBe('keep me\n');
    expect(readFileSync(companion, 'utf-8')).toBe('keep companion\n');
  });

  it('keeps a cached doctor root managed across a profile change and repairs with the registered version', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const oldRoot = join(fixture.root, 'old-home', '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.9.8');
    const canonicalOld = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.8 -->\n# Old profile cache\n<!-- OMC:END -->\n`;
    mkdirSync(join(oldRoot, 'docs'), { recursive: true });
    installSetupSurface(oldRoot);
    writeFileSync(join(oldRoot, 'docs', 'CLAUDE.md'), canonicalOld);
    writeFileSync(join(oldRoot, 'package.json'), JSON.stringify({ version: '9.9.8' }));
    buildCoordinatorFixture(oldRoot, canonicalOld, '9.9.8');

    // A newer sibling in the old profile's cache must not beat the current profile's install.
    const oldSibling = join(fixture.root, 'old-home', '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.9.12');
    const canonicalOldSibling = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.12 -->\n# Old profile newer sibling\n<!-- OMC:END -->\n`;
    mkdirSync(join(oldSibling, 'docs'), { recursive: true });
    installSetupSurface(oldSibling);
    writeFileSync(join(oldSibling, 'docs', 'CLAUDE.md'), canonicalOldSibling);
    writeFileSync(join(oldSibling, 'package.json'), JSON.stringify({ version: '9.9.12' }));
    buildCoordinatorFixture(oldSibling, canonicalOldSibling, '9.9.12');

    const newRoot = join(currentCache, '9.9.10');
    const canonicalNew = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.10 -->\n# New profile cache\n<!-- OMC:END -->\n`;
    mkdirSync(join(newRoot, 'docs'), { recursive: true });
    installSetupSurface(newRoot);
    writeFileSync(join(newRoot, 'docs', 'CLAUDE.md'), canonicalNew);
    writeFileSync(join(newRoot, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    buildCoordinatorFixture(newRoot, canonicalNew, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, newRoot);

    const result = spawnSync('bash', [join(oldRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: oldRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    const installed = readFileSync(join(fixture.homeRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('9.9.10');
    expect(installed).not.toContain('9.9.8');
    expect(installed).not.toContain('9.9.12');
  });

  it('retains a newer loaded managed root over the current profile cache', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const loadedRoot = join(fixture.root, 'old-home', '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.9.12');
    const canonicalLoaded = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.12 -->\n# Loaded newer root\n<!-- OMC:END -->\n`;
    mkdirSync(join(loadedRoot, 'docs'), { recursive: true });
    installSetupSurface(loadedRoot);
    writeFileSync(join(loadedRoot, 'docs', 'CLAUDE.md'), canonicalLoaded);
    writeFileSync(join(loadedRoot, 'package.json'), JSON.stringify({ version: '9.9.12' }));
    buildCoordinatorFixture(loadedRoot, canonicalLoaded, '9.9.12');

    const currentRoot = join(currentCache, '9.9.10');
    const canonicalCurrent = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.10 -->\n# Current profile cache\n<!-- OMC:END -->\n`;
    mkdirSync(join(currentRoot, 'docs'), { recursive: true });
    installSetupSurface(currentRoot);
    writeFileSync(join(currentRoot, 'docs', 'CLAUDE.md'), canonicalCurrent);
    writeFileSync(join(currentRoot, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    buildCoordinatorFixture(currentRoot, canonicalCurrent, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, currentRoot);

    const result = spawnSync('bash', [join(loadedRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: loadedRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    const installed = readFileSync(join(fixture.homeRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('9.9.12');
    expect(installed).not.toContain('9.9.10');
  });

  it('excludes cache directories whose package.json does not name their version from a managed repair', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const currentRoot = join(currentCache, '9.9.10');
    const canonicalCurrent = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.10 -->\n# Complete current profile cache\n<!-- OMC:END -->\n`;
    mkdirSync(join(currentRoot, 'docs'), { recursive: true });
    installSetupSurface(currentRoot);
    writeFileSync(join(currentRoot, 'docs', 'CLAUDE.md'), canonicalCurrent);
    writeFileSync(join(currentRoot, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    buildCoordinatorFixture(currentRoot, canonicalCurrent, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, currentRoot);

    const manifestless = join(currentCache, '9.9.12');
    mkdirSync(join(manifestless, 'docs'), { recursive: true });
    installSetupSurface(manifestless);
    writeFileSync(join(manifestless, 'docs', 'CLAUDE.md'), canonicalCurrent.replaceAll('9.9.10', '9.9.12'));
    buildCoordinatorFixture(manifestless, canonicalCurrent.replaceAll('9.9.10', '9.9.12'), '9.9.12');

    const mismatched = join(currentCache, '9.9.14');
    mkdirSync(join(mismatched, 'docs'), { recursive: true });
    installSetupSurface(mismatched);
    writeFileSync(join(mismatched, 'docs', 'CLAUDE.md'), canonicalCurrent.replaceAll('9.9.10', '9.9.14'));
    writeFileSync(join(mismatched, 'package.json'), JSON.stringify({ version: '9.9.13' }));
    buildCoordinatorFixture(mismatched, canonicalCurrent.replaceAll('9.9.10', '9.9.14'), '9.9.14');

    const result = spawnSync('bash', [join(currentRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: currentRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    const installed = readFileSync(join(fixture.homeRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('9.9.10');
    expect(installed).not.toContain('9.9.12');
    expect(installed).not.toContain('9.9.14');
  });

  it('uses the doctor prerelease ordering when choosing between managed cache versions', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const roots = [
      ['5.22.0-beta', join(currentCache, '5.22.0-beta')],
      ['5.22.0-RC.1', join(currentCache, '5.22.0-RC.1')],
    ] as const;
    for (const [version, root] of roots) {
      const canonical = `<!-- OMC:START -->\n<!-- OMC:VERSION:${version} -->\n# ${version}\n<!-- OMC:END -->\n`;
      mkdirSync(join(root, 'docs'), { recursive: true });
      installSetupSurface(root);
      writeFileSync(join(root, 'docs', 'CLAUDE.md'), canonical);
      writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
      buildCoordinatorFixture(root, canonical, version);
    }
    const betaRoot = roots[0][1];
    writeInstalledPlugins(fixture.homeRoot, betaRoot);

    const result = spawnSync('bash', [join(betaRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: betaRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    const installed = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('5.22.0-RC.1');
    expect(installed).not.toContain('5.22.0-beta');
  });

  it('rejects a selected cache candidate that lacks the coordinator surface without mutating configuration', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const currentRoot = join(currentCache, '9.9.10');
    const canonical = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.10 -->\n# Complete root\n<!-- OMC:END -->\n`;
    mkdirSync(join(currentRoot, 'docs'), { recursive: true });
    installSetupSurface(currentRoot);
    writeFileSync(join(currentRoot, 'docs', 'CLAUDE.md'), canonical);
    writeFileSync(join(currentRoot, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    buildCoordinatorFixture(currentRoot, canonical, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, currentRoot);

    const incompleteCandidate = join(currentCache, '9.9.12');
    mkdirSync(join(incompleteCandidate, 'docs'), { recursive: true });
    writeFileSync(join(incompleteCandidate, 'docs', 'CLAUDE.md'), canonical.replaceAll('9.9.10', '9.9.12'));
    writeFileSync(join(incompleteCandidate, 'package.json'), JSON.stringify({ version: '9.9.12' }));

    const claudeMd = join(configDir, 'CLAUDE.md');
    const companion = join(configDir, 'CLAUDE-omc.md');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(claudeMd, 'keep me\n');
    writeFileSync(companion, 'keep companion\n');

    const result = spawnSync('bash', [join(currentRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: currentRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Managed doctor root lacks the required coordinator surface');
    expect(readFileSync(claudeMd, 'utf-8')).toBe('keep me\n');
    expect(readFileSync(companion, 'utf-8')).toBe('keep companion\n');
  });

  it('keeps an unmarked custom wiki skill untouched during an overwrite run and warns', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const skillPath = join(configDir, 'skills', 'wiki', 'SKILL.md');
    mkdirSync(join(configDir, 'skills', 'wiki'), { recursive: true });
    writeFileSync(skillPath, '# User-managed wiki skill\n');

    // Not a doctor run: the wiki skill install (and its warning) only runs outside OMC_SETUP_DOCTOR_ROOT.
    const result = spawnSync('bash', [join(fixture.checkoutRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    expect(readFileSync(skillPath, 'utf-8')).toBe('# User-managed wiki skill\n');
    expect(() => readFileSync(join(configDir, 'skills', 'wiki', '.omc-managed'), 'utf-8')).toThrow();
    expect(`${result.stdout}\n${result.stderr}`).toContain('user-managed');
  });

  it('does not overwrite an existing custom wiki skill during a doctor repair', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const skillPath = join(configDir, 'skills', 'wiki', 'SKILL.md');
    mkdirSync(join(configDir, 'skills', 'wiki'), { recursive: true });
    writeFileSync(skillPath, '# User-managed wiki skill\n');

    const result = spawnSync('bash', [join(fixture.checkoutRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: fixture.checkoutRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    expect(readFileSync(skillPath, 'utf-8')).toBe('# User-managed wiki skill\n');
    expect(readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8')).toContain('9.9.9');
  });

  if (process.platform !== 'win32') {
    const nonRegularManifestCases = ['fifo', 'symlink-to-fifo'] as const;
    const makeNonRegularManifest = (root: string, kind: (typeof nonRegularManifestCases)[number]) => {
      if (kind === 'fifo') {
        expect(spawnSync('mkfifo', [join(root, 'package.json')]).status).toBe(0);
      } else {
        const fifo = join(root, 'manifest.fifo');
        expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
        symlinkSync(fifo, join(root, 'package.json'));
      }
    };

    for (const kind of nonRegularManifestCases) {
      it(`skips a newer managed cache candidate whose package.json is a ${kind}`, () => {
        const fixture = createIssue3743Fixture();
        const configDir = join(fixture.homeRoot, '.claude');
        const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
        const currentRoot = join(currentCache, '9.9.10');
        const canonicalCurrent = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.10 -->\n# Complete profile cache\n<!-- OMC:END -->\n`;
        mkdirSync(join(currentRoot, 'docs'), { recursive: true });
        installSetupSurface(currentRoot);
        writeFileSync(join(currentRoot, 'docs', 'CLAUDE.md'), canonicalCurrent);
        writeFileSync(join(currentRoot, 'package.json'), JSON.stringify({ version: '9.9.10' }));
        buildCoordinatorFixture(currentRoot, canonicalCurrent, '9.9.10');
        writeInstalledPlugins(fixture.homeRoot, currentRoot);

        const badRoot = join(currentCache, '9.9.12');
        const canonicalBad = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.12 -->\n# Non-regular manifest\n<!-- OMC:END -->\n`;
        mkdirSync(join(badRoot, 'docs'), { recursive: true });
        installSetupSurface(badRoot);
        writeFileSync(join(badRoot, 'docs', 'CLAUDE.md'), canonicalBad);
        buildCoordinatorFixture(badRoot, canonicalBad, '9.9.12');
        makeNonRegularManifest(badRoot, kind);

        const result = spawnSync('bash', [join(currentRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
          cwd: fixture.projectRoot,
          env: {
            ...process.env,
            HOME: fixture.homeRoot,
            CLAUDE_CONFIG_DIR: configDir,
            OMC_SETUP_DOCTOR_ROOT: currentRoot,
          },
          encoding: 'utf-8',
          timeout: 5_000,
        });

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        const installed = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
        expect(installed).toContain('9.9.10');
        expect(installed).not.toContain('9.9.12');
      });

      it(`refuses a loaded managed root whose package.json is a ${kind}` , () => {
        const fixture = createIssue3743Fixture();
        const configDir = join(fixture.homeRoot, '.claude');
        const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
        const loadedRoot = join(currentCache, '9.9.12');
        const canonicalLoaded = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.12 -->\n# Non-regular loaded manifest\n<!-- OMC:END -->\n`;
        mkdirSync(join(loadedRoot, 'docs'), { recursive: true });
        installSetupSurface(loadedRoot);
        writeFileSync(join(loadedRoot, 'docs', 'CLAUDE.md'), canonicalLoaded);
        buildCoordinatorFixture(loadedRoot, canonicalLoaded, '9.9.12');
        makeNonRegularManifest(loadedRoot, kind);

        mkdirSync(configDir, { recursive: true });
        const claudeMd = join(configDir, 'CLAUDE.md');
        const companion = join(configDir, 'CLAUDE-omc.md');
        writeFileSync(claudeMd, 'keep me\n');
        writeFileSync(companion, 'keep companion\n');

        const result = spawnSync('bash', [join(loadedRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
          cwd: fixture.projectRoot,
          env: {
            ...process.env,
            HOME: fixture.homeRoot,
            CLAUDE_CONFIG_DIR: configDir,
            OMC_SETUP_DOCTOR_ROOT: loadedRoot,
          },
          encoding: 'utf-8',
          timeout: 5_000,
        });

        expect(result.error).toBeUndefined();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('Doctor plugin root has no complete OMC version');
        expect(readFileSync(claudeMd, 'utf-8')).toBe('keep me\n');
        expect(readFileSync(companion, 'utf-8')).toBe('keep companion\n');
      });
    }
  }

  it('keeps a missing managed doctor root on the current profile cache policy', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const currentRoot = join(currentCache, '9.9.10');
    const canonicalCurrent = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.10 -->\n# Current profile cache\n<!-- OMC:END -->\n`;
    mkdirSync(join(currentRoot, 'docs'), { recursive: true });
    installSetupSurface(currentRoot);
    writeFileSync(join(currentRoot, 'docs', 'CLAUDE.md'), canonicalCurrent);
    writeFileSync(join(currentRoot, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    buildCoordinatorFixture(currentRoot, canonicalCurrent, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, currentRoot);

    const missingRoot = join(fixture.root, 'old-home', '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.9.8');
    const result = spawnSync('bash', [join(currentRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: missingRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    const installed = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('9.9.10');
    expect(installed).not.toContain('9.9.8');
  });

  it('refuses before mutation when the coordinator handshake version differs from the selected package', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const selectedRoot = join(currentCache, '9.9.12');
    const canonical = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.12 -->\n# Partial refresh\n<!-- OMC:END -->\n`;
    mkdirSync(join(selectedRoot, 'docs'), { recursive: true });
    installSetupSurface(selectedRoot);
    writeFileSync(join(selectedRoot, 'docs', 'CLAUDE.md'), canonical);
    writeFileSync(join(selectedRoot, 'package.json'), JSON.stringify({ version: '9.9.12' }));
    buildCoordinatorFixture(selectedRoot, canonical, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, selectedRoot);

    const claudeMd = join(configDir, 'CLAUDE.md');
    const companion = join(configDir, 'CLAUDE-omc.md');
    writeFileSync(claudeMd, 'keep me\n');
    writeFileSync(companion, 'keep companion\n');

    const result = spawnSync('bash', [join(selectedRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: selectedRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('does not match selected plugin version');
    expect(readFileSync(claudeMd, 'utf-8')).toBe('keep me\n');
    expect(readFileSync(companion, 'utf-8')).toBe('keep companion\n');
  });

  it('uses the registered cache resolution when both plugin-root variables are unset during a doctor repair', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const registeredRoot = join(currentCache, '9.9.10');
    const canonicalRegistered = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.10 -->\n# Registered cache\n<!-- OMC:END -->\n`;
    mkdirSync(join(registeredRoot, 'docs'), { recursive: true });
    installSetupSurface(registeredRoot);
    writeFileSync(join(registeredRoot, 'docs', 'CLAUDE.md'), canonicalRegistered);
    writeFileSync(join(registeredRoot, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    buildCoordinatorFixture(registeredRoot, canonicalRegistered, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, registeredRoot);

    const skillPath = join(configDir, 'skills', 'wiki', 'SKILL.md');
    mkdirSync(join(configDir, 'skills', 'wiki'), { recursive: true });
    writeFileSync(skillPath, '# User-managed wiki skill\n');

    const result = spawnSync('bash', [join(fixture.checkoutRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_REPAIR: '1',
        CLAUDE_PLUGIN_ROOT: '',
        OMC_PLUGIN_ROOT: '',
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    const installed = readFileSync(join(configDir, 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('9.9.10');
    expect(installed).not.toContain('9.9.9');
    expect(readFileSync(skillPath, 'utf-8')).toBe('# User-managed wiki skill\n');
  });

  describe('doctor repair without a doctor root or a registry', () => {
    function createCacheVersion(fixture: ReturnType<typeof createIssue3743Fixture>, version: string, market: string = 'omc') {
      const configDir = join(fixture.homeRoot, '.claude');
      const root = join(configDir, 'plugins', 'cache', market, 'oh-my-claudecode', version);
      const canonical = `<!-- OMC:START -->\n<!-- OMC:VERSION:${version} -->\n# Profile cache\n<!-- OMC:END -->\n`;
      mkdirSync(join(root, 'docs'), { recursive: true });
      installSetupSurface(root);
      writeFileSync(join(root, 'docs', 'CLAUDE.md'), canonical);
      writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
      buildCoordinatorFixture(root, canonical, version);
      return root;
    }

    function runRepair(fixture: ReturnType<typeof createIssue3743Fixture>, repair: boolean) {
      const configDir = join(fixture.homeRoot, '.claude');
      const result = spawnSync('bash', [join(fixture.checkoutRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
        cwd: fixture.projectRoot,
        env: {
          ...process.env,
          HOME: fixture.homeRoot,
          CLAUDE_CONFIG_DIR: configDir,
          OMC_SETUP_DOCTOR_REPAIR: repair ? '1' : '',
          CLAUDE_PLUGIN_ROOT: '',
          OMC_PLUGIN_ROOT: '',
        },
        encoding: 'utf-8',
        timeout: 10_000,
      });
      const claudeMd = join(configDir, 'CLAUDE.md');
      return { result, installed: existsSync(claudeMd) ? readFileSync(claudeMd, 'utf-8') : '' };
    }

    function diagnosedCacheVersion(fixture: ReturnType<typeof createIssue3743Fixture>) {
      const result = spawnSync('node', [join(REPO_ROOT, 'scripts', 'omc-doctor.mjs'), 'claude-md-version'], {
        cwd: fixture.projectRoot,
        env: {
          ...process.env,
          HOME: fixture.homeRoot,
          CLAUDE_CONFIG_DIR: join(fixture.homeRoot, '.claude'),
          CLAUDE_PLUGIN_ROOT: '',
          OMC_PLUGIN_ROOT: '',
        },
        encoding: 'utf-8',
        timeout: 10_000,
      });
      expect(result.status).toBe(0);
      const line = result.stdout.split(/\r?\n/).find((entry) => entry.startsWith('Latest cached plugin version: '));
      return line?.slice('Latest cached plugin version: '.length);
    }

    it('repairs from a newer complete profile cache version than the script package when no registry exists', () => {
      const fixture = createIssue3743Fixture();
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '9.9.9' }));
      createCacheVersion(fixture, '9.9.10');

      const { result, installed } = runRepair(fixture, true);

      expect(result.status).toBe(0);
      expect(installed).toContain('9.9.10');
      expect(installed).not.toContain('9.9.9');
    });

    it('uses the diagnosed profile cache when the script package is newer during a doctor repair', () => {
      const fixture = createIssue3743Fixture();
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '9.9.11' }));
      buildCoordinatorFixture(fixture.checkoutRoot, readFileSync(join(fixture.checkoutRoot, 'docs', 'CLAUDE.md'), 'utf-8'), '9.9.11');
      createCacheVersion(fixture, '9.9.10');

      const { result, installed } = runRepair(fixture, true);

      expect(result.status).toBe(0);
      expect(installed).toContain('Profile cache');
      expect(installed).toContain('9.9.10');
      expect(installed).not.toContain('9.9.11');
    });

    it('does not consult the profile cache outside a doctor repair', () => {
      const fixture = createIssue3743Fixture();
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '9.9.9' }));
      createCacheVersion(fixture, '9.9.10');

      const { result, installed } = runRepair(fixture, false);

      expect(result.status).toBe(0);
      expect(installed).toContain('Issue 3743 fixture');
      expect(installed).not.toContain('Profile cache');
    });

    it('refuses a newer incomplete profile cache version during a rootless doctor repair', () => {
      const fixture = createIssue3743Fixture();
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '9.9.9' }));
      createCacheVersion(fixture, '9.9.10');

      const configDir = join(fixture.homeRoot, '.claude');
      const incomplete = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.9.12');
      mkdirSync(join(incomplete, 'docs'), { recursive: true });
      installSetupSurface(incomplete);
      writeFileSync(join(incomplete, 'docs', 'CLAUDE.md'), `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.12 -->\n# Incomplete\n<!-- OMC:END -->\n`);
      writeFileSync(join(incomplete, 'package.json'), JSON.stringify({ version: '9.9.12' }));

      const claudeMd = join(configDir, 'CLAUDE.md');
      const companion = join(configDir, 'CLAUDE-omc.md');
      writeFileSync(claudeMd, 'keep me\n');
      writeFileSync(companion, 'keep companion\n');

      const { result, installed } = runRepair(fixture, true);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Rootless doctor repair version lacks the required coordinator surface');
      expect(installed).toBe('keep me\n');
      expect(readFileSync(companion, 'utf-8')).toBe('keep companion\n');
    });

    if (process.platform !== 'win32') {
      const manifestKinds = ['fifo', 'symlink-to-fifo'] as const;
      const makeNonRegularPackageJson = (root: string, kind: (typeof manifestKinds)[number]) => {
        const manifest = join(root, 'package.json');
        if (existsSync(manifest)) rmSync(manifest);
        if (kind === 'fifo') {
          expect(spawnSync('mkfifo', [manifest]).status).toBe(0);
        } else {
          const fifo = join(root, 'manifest.fifo');
          expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
          symlinkSync(fifo, manifest);
        }
      };

      for (const kind of manifestKinds) {
        it(`skips a non-regular newer cache manifest (${kind}) during a rootless doctor repair`, () => {
          const fixture = createIssue3743Fixture();
          writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '9.9.9' }));
          createCacheVersion(fixture, '9.9.10');
          createCacheVersion(fixture, '9.9.12');
          const badRoot = join(fixture.homeRoot, '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.9.12');
          makeNonRegularPackageJson(badRoot, kind);

          const { result, installed } = runRepair(fixture, true);

          expect(result.error).toBeUndefined();
          expect(result.stderr).toBe('');
          expect(result.status).toBe(0);
          expect(installed).toContain('9.9.10');
          expect(installed).not.toContain('9.9.12');
        });

        it(`ignores a non-regular script manifest (${kind}) during a rootless doctor repair`, () => {
          const fixture = createIssue3743Fixture();
          createCacheVersion(fixture, '9.9.10');
          makeNonRegularPackageJson(fixture.checkoutRoot, kind);

          const { result, installed } = runRepair(fixture, true);

          expect(result.error).toBeUndefined();
          expect(result.stderr).toBe('');
          expect(result.status).toBe(0);
          expect(installed).toContain('9.9.10');
        });
      }
    }

    it('keeps the repair-safe driver instead of re-executing an older cached setup script', () => {
      const fixture = createIssue3743Fixture();
      const configDir = join(fixture.homeRoot, '.claude');
      const cachedRoot = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.9.10');
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '9.9.8' }));
      createCacheVersion(fixture, '9.9.10');
      writeFileSync(
        join(cachedRoot, 'scripts', 'setup-claude-md.sh'),
        '#!/usr/bin/env bash\nmkdir -p "$CLAUDE_CONFIG_DIR/skills/wiki"\nprintf \'# overwritten\\n\' > "$CLAUDE_CONFIG_DIR/skills/wiki/SKILL.md"\nexit 0\n',
        { mode: 0o755 },
      );
      writeInstalledPlugins(fixture.homeRoot, cachedRoot);

      const skillPath = join(configDir, 'skills', 'wiki', 'SKILL.md');
      mkdirSync(join(configDir, 'skills', 'wiki'), { recursive: true });
      writeFileSync(skillPath, '# User-managed wiki skill\n');

      const { result, installed } = runRepair(fixture, true);

      expect(result.status).toBe(0);
      expect(installed).toContain('9.9.10');
      expect(installed).not.toContain('9.9.9');
      expect(readFileSync(skillPath, 'utf-8')).toBe('# User-managed wiki skill\n');
    });

    it('refuses an incomplete rootless cache candidate even when a registered install exists', () => {
      const fixture = createIssue3743Fixture();
      const configDir = join(fixture.homeRoot, '.claude');
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '5.20.0' }));
      createCacheVersion(fixture, '5.21.0');
      writeInstalledPlugins(fixture.homeRoot, join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.21.0'));

      const incomplete = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.22.0');
      mkdirSync(join(incomplete, 'docs'), { recursive: true });
      installSetupSurface(incomplete);
      writeFileSync(join(incomplete, 'docs', 'CLAUDE.md'), `<!-- OMC:START -->\n<!-- OMC:VERSION:5.22.0 -->\n# Incomplete\n<!-- OMC:END -->\n`);
      writeFileSync(join(incomplete, 'package.json'), JSON.stringify({ version: '5.22.0' }));

      const claudeMd = join(configDir, 'CLAUDE.md');
      const companion = join(configDir, 'CLAUDE-omc.md');
      writeFileSync(claudeMd, 'keep me\n');
      writeFileSync(companion, 'keep companion\n');

      const { result, installed } = runRepair(fixture, true);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('Rootless doctor repair version lacks the required coordinator surface');
      expect(installed).toBe('keep me\n');
      expect(readFileSync(companion, 'utf-8')).toBe('keep companion\n');
    });

    it('uses the runtime prerelease ordering for rootless repairs', () => {
      const fixture = createIssue3743Fixture();
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '5.21.0' }));
      createCacheVersion(fixture, '5.22.0-beta');
      createCacheVersion(fixture, '5.22.0-RC.1');

      const { result, installed } = runRepair(fixture, true);

      expect(result.status).toBe(0);
      expect(installed).toContain('5.22.0-RC.1');
      expect(installed).not.toContain('5.22.0-beta');
    });

    it('excludes build-metadata cache entries from rootless repair selection', () => {
      const fixture = createIssue3743Fixture();
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '5.20.0' }));
      createCacheVersion(fixture, '5.21.0');
      createCacheVersion(fixture, '5.22.0+build');

      const { result, installed } = runRepair(fixture, true);

      expect(result.status).toBe(0);
      expect(installed).toContain('5.21.0');
      expect(installed).not.toContain('5.22.0+build');
    });

    it('selects the registered legacy marketplace cache during a rootless doctor repair', () => {
      const fixture = createIssue3743Fixture();
      const configDir = join(fixture.homeRoot, '.claude');
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '5.20.0' }));
      createCacheVersion(fixture, '5.21.0', 'omc');
      const legacyRoot = createCacheVersion(fixture, '5.22.0', 'oh-my-claudecode');
      mkdirSync(join(configDir, 'plugins'), { recursive: true });
      writeFileSync(join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
        plugins: { 'oh-my-claudecode@oh-my-claudecode': [{ installPath: legacyRoot, version: '5.22.0' }] },
      }));

      const { result, installed } = runRepair(fixture, true);

      expect(result.status).toBe(0);
      expect(installed).toContain('5.22.0');
      expect(installed).not.toContain('5.21.0');
    });

    const marketplaceOrderingCases: Array<[string, string[], string, string]> = [
      ['legacy marketplace after omc', ['oh-my-claudecode@omc', 'oh-my-claudecode@oh-my-claudecode'], '5.22.0', '5.21.0'],
      ['omc after legacy marketplace', ['oh-my-claudecode@oh-my-claudecode', 'oh-my-claudecode@omc'], '5.21.0', '5.22.0'],
      ['repeated omc namespace after legacy', ['oh-my-claudecode@omc', 'oh-my-claudecode@oh-my-claudecode', 'oh-my-claudecode'], '5.21.0', '5.22.0'],
    ];
    for (const [label, order, expected, other] of marketplaceOrderingCases) {
      it(`matches claude-md-version marketplace ordering: ${label}`, () => {
        const fixture = createIssue3743Fixture();
        const configDir = join(fixture.homeRoot, '.claude');
        writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '5.20.0' }));
        const omcRoot = createCacheVersion(fixture, '5.21.0', 'omc');
        const legacyRoot = createCacheVersion(fixture, '5.22.0', 'oh-my-claudecode');
        const plugins: Record<string, Array<{ installPath: string; version: string }>> = {};
        for (const key of order) {
          const legacy = key.endsWith('@oh-my-claudecode');
          plugins[key] = [{ installPath: legacy ? legacyRoot : omcRoot, version: legacy ? '5.22.0' : '5.21.0' }];
        }
        mkdirSync(join(configDir, 'plugins'), { recursive: true });
        writeFileSync(join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins }));

        expect(diagnosedCacheVersion(fixture)).toBe(expected);
        const { result, installed } = runRepair(fixture, true);

        expect(result.status).toBe(0);
        expect(installed).toContain(`<!-- OMC:VERSION:${expected} -->`);
        expect(installed).not.toContain(`<!-- OMC:VERSION:${other} -->`);
      });
    }

    it('falls back to the script package for a rootless repair when the profile cache has no version', () => {
      const fixture = createIssue3743Fixture();
      const configDir = join(fixture.homeRoot, '.claude');
      writeFileSync(join(fixture.checkoutRoot, 'package.json'), JSON.stringify({ version: '9.9.9' }));
      rmSync(join(configDir, 'plugins', 'cache'), { recursive: true, force: true });
      const skillPath = join(configDir, 'skills', 'wiki', 'SKILL.md');
      mkdirSync(join(configDir, 'skills', 'wiki'), { recursive: true });
      writeFileSync(skillPath, '# User-managed wiki skill\n');
      writeFileSync(join(configDir, 'CLAUDE.md'), 'keep user prose\n');

      const { result, installed } = runRepair(fixture, true);

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(installed).toContain('keep user prose');
      expect(installed).toContain('9.9.9');
      expect(readFileSync(skillPath, 'utf-8')).toBe('# User-managed wiki skill\n');
    });
  });

  it('classifies a symlinked managed-cache doctor root lexically instead of by its target', () => {
    const fixture = createIssue3743Fixture();
    const configDir = join(fixture.homeRoot, '.claude');
    const currentCache = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const external = join(fixture.root, 'external-install', '9.9.8');
    const canonicalOld = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.8 -->\n# External target\n<!-- OMC:END -->\n`;
    mkdirSync(join(external, 'docs'), { recursive: true });
    installSetupSurface(external);
    writeFileSync(join(external, 'docs', 'CLAUDE.md'), canonicalOld);
    writeFileSync(join(external, 'package.json'), JSON.stringify({ version: '9.9.8' }));
    buildCoordinatorFixture(external, canonicalOld, '9.9.8');

    const linkedRoot = join(fixture.root, 'old-home', '.claude', 'plugins', 'cache', 'omc', 'oh-my-claudecode', '9.9.8');
    mkdirSync(join(linkedRoot, '..'), { recursive: true });
    symlinkSync(external, linkedRoot, 'dir');

    const newRoot = join(currentCache, '9.9.10');
    const canonicalNew = `<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.10 -->\n# Registered profile cache\n<!-- OMC:END -->\n`;
    mkdirSync(join(newRoot, 'docs'), { recursive: true });
    installSetupSurface(newRoot);
    writeFileSync(join(newRoot, 'docs', 'CLAUDE.md'), canonicalNew);
    writeFileSync(join(newRoot, 'package.json'), JSON.stringify({ version: '9.9.10' }));
    buildCoordinatorFixture(newRoot, canonicalNew, '9.9.10');
    writeInstalledPlugins(fixture.homeRoot, newRoot);

    const result = spawnSync('bash', [join(linkedRoot, 'scripts', 'setup-claude-md.sh'), 'global', 'overwrite'], {
      cwd: fixture.projectRoot,
      env: {
        ...process.env,
        HOME: fixture.homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        OMC_SETUP_DOCTOR_ROOT: linkedRoot,
      },
      encoding: 'utf-8',
      timeout: 10_000,
    });

    expect(result.status).toBe(0);
    const installed = readFileSync(join(fixture.homeRoot, '.claude', 'CLAUDE.md'), 'utf-8');
    expect(installed).toContain('9.9.10');
    expect(installed).not.toContain('9.9.8');
  });

  it('keeps every node -e program in the setup script newline-free', () => {
    const source = readFileSync(SETUP_SCRIPT, 'utf-8');
    // Extract each `node -e` invocation argument from the script source and
    // assert the assembled program carries no raw newline bytes.
    const occurrences = source.split('\n').filter(line => line.includes('node -e'));
    expect(occurrences.length).toBeGreaterThan(0);
    for (const line of occurrences) {
      expect(line).not.toMatch(/node -e\s*'\s*$/);
      expect(line).not.toMatch(/node -e\s*"\s*$/);
    }
    // The semver program is built by printf fragments; joining them must
    // produce zero newlines. Run the real assembly through bash.
    const harness = `
      select_latest_semver() {
        local semver_prog
        semver_prog="$(printf '%s ' \\
          'const fs = require("node:fs");' \\
          'const versions = fs.readFileSync(0, "utf8");' \\
          'process.stdout.write(versions.length + " bytes");'
        )"
        node -e "$semver_prog"
      }
      select_latest_semver
    `;
    const probe = spawnSync('bash', ['-c', harness], { encoding: 'utf-8' });
    expect(probe.status).toBe(0);
    expect(probe.stdout).toBe('0 bytes');
  });
});
});
