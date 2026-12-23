import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { renderEvidence, resolveAssetsTarget } from '../evidence.js';
import { installFakeTools, prependPath, readGhCalls, setGhRules } from './fakes.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let root: string;
let binDir: string;
let restorePath: () => void;
let savedXdg: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-evidence-'));
  binDir = join(root, 'bin');
  installFakeTools(binDir, join(root, 'home'));
  restorePath = prependPath(binDir);
  setGhRules(binDir, [{ match: 'contents/', stdout: '{}' }]);
  savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'xdg');
});

afterEach(() => {
  restorePath();
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function writeUserConfig(body: unknown): void {
  mkdirSync(join(root, 'xdg', 'claude-omc'), { recursive: true });
  writeFileSync(join(root, 'xdg', 'claude-omc', 'config.jsonc'), JSON.stringify(body));
}

describe('verify-pr evidence', () => {
  it('reads the assets target from the user config and ignores a project config in the working directory', () => {
    writeUserConfig({ verifyPr: { assetsRepo: 'dobry/repo', assetsBranch: 'assets' } });
    const project = join(root, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ verifyPr: { assetsRepo: 'zly/repo', assetsBranch: 'evil' } }));
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    expect(resolveAssetsTarget({})).toEqual({ repo: 'dobry/repo', branch: 'assets' });
  });

  it('lets the OMC_VERIFY_ASSETS_* variables win over the user config', () => {
    writeUserConfig({ verifyPr: { assetsRepo: 'dobry/repo', assetsBranch: 'assets' } });
    expect(resolveAssetsTarget({
      OMC_VERIFY_ASSETS_REPO: 'env/repo',
      OMC_VERIFY_ASSETS_BRANCH: 'env-branch',
    })).toEqual({ repo: 'env/repo', branch: 'env-branch' });
  });

  it('has no assets target when nothing is configured', () => {
    expect(resolveAssetsTarget({})).toBeUndefined();
  });

  it('skips PNG names outside [A-Za-z0-9._-] and uploads nothing for them', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000002');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', 'x)[y].png'), PNG);
    const markdown = renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } });
    expect(readGhCalls(binDir)).toEqual([]);
    expect(markdown).not.toContain('x)[y]');
    expect(markdown).toContain('1 evidence file(s) skipped');
  });

  it('uploads PNG evidence to the configured assets repo and links it', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000000');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), PNG);
    const markdown = renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } });
    const upload = readGhCalls(binDir).find((call) => call.args.some((arg) => arg.startsWith('repos/dobry/repo/contents/')));
    expect(upload).toBeDefined();
    expect(upload!.args).toContain(`repos/dobry/repo/contents/verify-pr/pr7/${basename(roundDir)}/evidence/01-ab.png`);
    expect(JSON.parse(upload!.input).branch).toBe('assets');
    expect(markdown).toContain('raw.githubusercontent.com/dobry/repo/assets/');
  });

  it('lists PNG names only and uploads nothing without an assets repo', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000001');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), PNG);
    const markdown = renderEvidence({ roundDir, pr: 7, target: undefined });
    expect(readGhCalls(binDir)).toEqual([]);
    expect(markdown).toContain('01-ab.png');
    expect(markdown).not.toContain('![');
  });

  it('keeps the safe PNG names with a target and without one, and counts the skipped name', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000003');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', 'ok.png'), PNG);
    writeFileSync(join(roundDir, 'evidence', 'bad](x).png'), PNG);
    const withTarget = renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } });
    const uploads = readGhCalls(binDir).filter((call) => call.args.some((arg) => arg.startsWith('repos/dobry/repo/contents/')));
    expect(uploads).toHaveLength(1);
    expect(uploads[0].args.join(' ')).toContain('evidence/ok.png');
    expect(withTarget).toContain('1 evidence file(s) skipped');
    expect(withTarget).not.toContain('bad');
    const withoutTarget = renderEvidence({ roundDir, pr: 7, target: undefined });
    expect(withoutTarget).toContain('ok.png');
    expect(withoutTarget).toContain('1 evidence file(s) skipped');
  });

  it('raises a 404 from the contents API instead of linking a missing file', () => {
    setGhRules(binDir, [{ match: 'contents/', code: 1, stderr: 'gh: Not Found (HTTP 404)\n' }]);
    const roundDir = join(root, 'pr7-verify-20261218-000005');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), PNG);
    expect(() => renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } })).toThrow(/HTTP 404/);
  });

  it('refuses a link named .png and uploads nothing, so a link to a secret file is never sent', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000007');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    const secret = join(root, 'hosts.yml');
    writeFileSync(secret, 'github.com:\n  oauth_token: gho_example\n');
    symlinkSync(secret, join(roundDir, 'evidence', '01-link.png'));
    expect(() => renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } })).toThrow(/not a regular file/);
    expect(readGhCalls(binDir)).toEqual([]);
  });

  it('refuses a text file named .png and uploads nothing', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000008');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-log.png'), 'GH_TOKEN=example\n');
    expect(() => renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } })).toThrow(/PNG signature/);
    expect(readGhCalls(binDir)).toEqual([]);
  });

  it('checks every file before the first upload, so one text file stops the whole set', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000009');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', 'a-ok.png'), PNG);
    writeFileSync(join(roundDir, 'evidence', 'b-bad.png'), 'not an image\n');
    expect(() => renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } })).toThrow(/PNG signature/);
    expect(readGhCalls(binDir)).toEqual([]);
  });

  it('raises a 422 that does not say the sha is missing', () => {
    setGhRules(binDir, [{ match: 'contents/', code: 1, stderr: 'gh: Validation failed (HTTP 422)\n' }]);
    const roundDir = join(root, 'pr7-verify-20261218-000006');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), PNG);
    expect(() => renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } })).toThrow(/HTTP 422/);
  });

  it('treats a 422 saying the sha is missing as a file already uploaded', () => {
    setGhRules(binDir, [{ match: 'contents/', code: 1, stderr: 'gh: Invalid request.\n\n"sha" wasn\'t supplied. (HTTP 422)\n' }]);
    const roundDir = join(root, 'pr7-verify-20261218-000004');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), PNG);
    const markdown = renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } });
    expect(markdown).toContain(`raw.githubusercontent.com/dobry/repo/assets/verify-pr/pr7/${basename(roundDir)}/evidence/01-ab.png`);
  });
});
