import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { renderEvidence, renderTerminalDetails, resolveAssetsTarget } from '../evidence.js';
import { installFakeTools, prependPath, readGhCalls, setGhRules } from './fakes.js';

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

  it('puts terminal output in a details block as plain text without ANSI sequences', () => {
    const block = renderTerminalDetails('exec-1.log', '\u001b[31mFAIL\u001b[0m case one\n');
    expect(block).toContain('<details>');
    expect(block).toContain('FAIL case one');
    expect(block).not.toContain('\u001b');
  });

  it('keeps terminal output inside a fence that no line of the output can close', () => {
    const block = renderTerminalDetails('exec-1.log', 'ok\n```\n</details>\n![x](https://evil.example/p.png)\n');
    expect(block.endsWith('\n````\n</details>\n')).toBe(true);
  });

  it('escapes HTML and mention characters in the summary name', () => {
    const block = renderTerminalDetails('<a href="x">@org/maintainers</a>', 'ok\n');
    expect(block).toContain('<summary>&lt;a href="x"&gt;&#64;org/maintainers&lt;/a&gt;</summary>');
  });

  it('skips PNG names outside [A-Za-z0-9._-] and uploads nothing for them', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000002');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', 'x)[y].png'), Buffer.from([0x89]));
    const markdown = renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } });
    expect(readGhCalls(binDir)).toEqual([]);
    expect(markdown).not.toContain('x)[y]');
    expect(markdown).toContain('1 evidence file(s) skipped');
  });

  it('uploads PNG evidence to the configured assets repo and links it', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000000');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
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
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), Buffer.from([0x89]));
    const markdown = renderEvidence({ roundDir, pr: 7, target: undefined });
    expect(readGhCalls(binDir)).toEqual([]);
    expect(markdown).toContain('01-ab.png');
    expect(markdown).not.toContain('![');
  });

  it('fences output that holds a run of five backticks in a six-backtick fence, with the output unchanged', () => {
    const block = renderTerminalDetails('exec-2.log', 'before\n`````\nafter\n');
    expect(block.endsWith('\n``````\n</details>\n')).toBe(true);
    expect(block).toContain('\n`````\nafter\n');
  });

  it('renders output with very many backtick runs without throwing', () => {
    const block = renderTerminalDetails('big', 'a`'.repeat(500_000));
    expect(block.endsWith('\n```\n</details>\n')).toBe(true);
  });

  it('keeps the safe PNG names with a target and without one, and counts the skipped name', () => {
    const roundDir = join(root, 'pr7-verify-20261218-000003');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', 'ok.png'), Buffer.from([0x89]));
    writeFileSync(join(roundDir, 'evidence', 'bad](x).png'), Buffer.from([0x89]));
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
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), Buffer.from([0x89]));
    expect(() => renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } })).toThrow(/HTTP 404/);
  });

  it('raises a 422 that does not say the sha is missing', () => {
    setGhRules(binDir, [{ match: 'contents/', code: 1, stderr: 'gh: Validation failed (HTTP 422)\n' }]);
    const roundDir = join(root, 'pr7-verify-20261218-000006');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), Buffer.from([0x89]));
    expect(() => renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } })).toThrow(/HTTP 422/);
  });

  it('treats a 422 saying the sha is missing as a file already uploaded', () => {
    setGhRules(binDir, [{ match: 'contents/', code: 1, stderr: 'gh: Invalid request.\n\n"sha" wasn\'t supplied. (HTTP 422)\n' }]);
    const roundDir = join(root, 'pr7-verify-20261218-000004');
    mkdirSync(join(roundDir, 'evidence'), { recursive: true });
    writeFileSync(join(roundDir, 'evidence', '01-ab.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const markdown = renderEvidence({ roundDir, pr: 7, target: { repo: 'dobry/repo', branch: 'assets' } });
    expect(markdown).toContain(`raw.githubusercontent.com/dobry/repo/assets/verify-pr/pr7/${basename(roundDir)}/evidence/01-ab.png`);
  });
});
