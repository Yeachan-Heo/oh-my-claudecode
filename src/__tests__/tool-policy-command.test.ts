/**
 * `omc tool-policy test` (one call against the switch, or against one policy file) and `omc tool-policy backtest` (one
 * catalog policy replayed on the Bash calls of local transcripts), plus the tool-policy-draft skill registration.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toolPolicyBacktest, toolPolicyList, toolPolicyShowTarget, toolPolicyTest } from '../cli/commands/tool-policy.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const FOO_POLICY = `export default {
  name: 'no-foo',
  description: 'Refuses a Bash command that contains foo.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: ({ toolInput }) => (String(toolInput.command).includes('foo') ? { decision: 'deny', reason: 'foo is refused' } : undefined),
};
`;

const SUDO_POLICY = `export default {
  name: 'no-sudo',
  description: 'Refuses a Bash command that starts with sudo.',
  events: ['PreToolUse'],
  tools: ['Bash'],
  fn: ({ toolInput }) => (String(toolInput.command).startsWith('sudo ') ? { decision: 'deny', reason: 'sudo is refused' } : undefined),
};
`;

let tmp = '';
let project = '';
let home = '';
let previousConfigDir: string | undefined;

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tool-policy-command-')));
  project = join(tmp, 'project');
  home = join(tmp, 'home');
  mkdirSync(join(project, '.omc'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(project, '.omc', 'tool-policies.json'), JSON.stringify({ enabledPolicies: ['block-sudo'] }));
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
});

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  rmSync(tmp, { recursive: true, force: true });
});

describe('omc tool-policy test', () => {
  it('exits 0 when the decision is the expected one and 1 when it is not', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(await toolPolicyTest({ cwd: project, home, tool: 'Bash', command: 'sudo ls', expect: 'deny', out })).toBe(0);
    expect(lines.join('\n')).toContain('deny');
    expect(await toolPolicyTest({ cwd: project, home, tool: 'Bash', command: 'sudo ls', expect: 'allow', out })).toBe(1);
    expect(await toolPolicyTest({ cwd: project, home, tool: 'Bash', command: 'ls', expect: 'allow', out })).toBe(0);
  });

  it('refuses an event other than PreToolUse', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(await toolPolicyTest({ cwd: project, home, event: 'PostToolUse', tool: 'Bash', command: 'ls', expect: 'allow', out })).toBe(1);
  });

  it('exits 2, not 0 or 1, when the policy file is missing or does not load', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(await toolPolicyTest({ cwd: project, home, tool: 'Bash', command: 'ls', expect: 'allow', file: join(tmp, 'missing.mjs'), out })).toBe(2);
    expect(lines.join('\n')).toContain('no such file');
    const broken = join(tmp, 'broken.mjs');
    writeFileSync(broken, 'export default { name: ');
    expect(await toolPolicyTest({ cwd: project, home, tool: 'Bash', command: 'ls', expect: 'allow', file: broken, out })).toBe(2);
    expect(lines.join('\n')).toContain('decision: error');
  });

  it('says when the switch is off for a call that is not a file test', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    process.env.OMC_TOOL_POLICIES = '0';
    try {
      expect(await toolPolicyTest({ cwd: project, home, tool: 'Bash', command: 'sudo ls', expect: 'allow', out })).toBe(0);
    } finally {
      delete process.env.OMC_TOOL_POLICIES;
    }
    expect(lines.join('\n')).toContain('OMC_TOOL_POLICIES=0');
  });

  it('runs one policy file without trusting it and writes no trust file', async () => {
    const file = join(tmp, 'no-foo.mjs');
    writeFileSync(file, FOO_POLICY);
    const out = () => undefined;
    expect(await toolPolicyTest({ cwd: project, home, tool: 'Bash', command: 'foo', expect: 'deny', file, out })).toBe(0);
    expect(existsSync(join(home, '.omc', 'tool-policy-trust.json'))).toBe(false);
  });
});

describe('omc tool-policy backtest', () => {
  const now = new Date().toISOString();
  // The search reads the transcripts of the git top level of the working directory, which is this repository under test.
  const bashEntry = (command: string) =>
    JSON.stringify({
      type: 'assistant',
      sessionId: 'ses-bt',
      cwd: process.cwd(),
      timestamp: now,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu', name: 'Bash', input: { command } }] },
    });

  beforeAll(() => {
    const dir = join(tmp, 'claude', 'projects', encodeProjectPath(process.cwd()));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ses-bt.jsonl'), [bashEntry('ls -la'), bashEntry('sudo rm /tmp/x'), bashEntry('echo hi')].join('\n') + '\n');
  });

  it('replays the policy on the Bash calls of the transcripts and prints each hit', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(await toolPolicyBacktest('block-sudo', { cwd: project, days: 7, out })).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('sudo rm /tmp/x');
    expect(text).not.toContain('echo hi');
    expect(text).toContain('1 hit(s) in 3 Bash call(s)');
  });

  it('confines the replay to one session when --session is given', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(await toolPolicyBacktest('block-sudo', { cwd: project, days: 7, session: 'other', out })).toBe(0);
    expect(lines.join('\n')).toContain('0 hit(s) in 0 Bash call(s)');
  });

  it('replays a policy file on the transcripts and counts the calls it refuses', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    const file = join(tmp, 'no-sudo.mjs');
    writeFileSync(file, SUDO_POLICY);
    expect(await toolPolicyBacktest(file, { cwd: project, days: 7, out })).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('sudo rm /tmp/x');
    expect(text).not.toContain('echo hi');
    expect(text).toContain('1 hit(s) in 3 Bash call(s)');
  });

  it('exits 2 at the first call that the policy file fails on, and says so', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    const broken = join(tmp, 'broken-backtest.mjs');
    writeFileSync(broken, 'export default { name: ');
    expect(await toolPolicyBacktest(broken, { cwd: project, days: 7, out })).toBe(2);
    expect(lines.join('\n')).toContain('failed on a Bash call');
  });

  it('exits 2 for a policy file that does not exist', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(await toolPolicyBacktest(join(tmp, 'no-such.mjs'), { cwd: project, days: 7, out })).toBe(2);
    expect(lines.join('\n')).toContain('no such file');
  });

  it('refuses a policy name that is not in the catalog', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(await toolPolicyBacktest('no-such-policy', { cwd: project, days: 7, out })).toBe(1);
    expect(lines.join('\n')).toContain('unknown policy');
  });
});

describe('omc tool-policy list', () => {
  it('lists an enabled pack policy with its tools, and whether its file still matches the pack checksums', () => {
    const dir = join(home, '.omc', 'tool-policy-packs', 'listed');
    const files: Record<string, string> = {
      'manifest.json': JSON.stringify({ name: 'listed', version: '1.0.0', policies: [{ name: 'guard', file: 'guard.mjs', tools: ['Bash'], category: 'remote', safeUnattended: true, description: 'Guards Bash.' }] }),
      'guard.mjs': "export default { name: 'guard', events: ['PreToolUse'], tools: ['Bash'], fn: () => undefined };\n",
    };
    mkdirSync(dir, { recursive: true });
    for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, file), body);
    writeFileSync(join(dir, 'SHA256SUMS'), Object.entries(files).map(([file, body]) => `${createHash('sha256').update(body).digest('hex')}  ${file}\n`).join(''));
    writeFileSync(join(home, '.omc', 'tool-policies.json'), JSON.stringify({ enabledPolicies: ['listed/guard'] }));
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(toolPolicyList({ cwd: project, home, out })).toBe(0);
    expect(lines).toContain('on  listed/guard  (pack policy; Bash; ready)');
    writeFileSync(join(dir, 'guard.mjs'), '// changed\n');
    lines.length = 0;
    expect(toolPolicyList({ cwd: project, home, out })).toBe(0);
    expect(lines).toContain('on  listed/guard  (pack policy; Bash; file missing or checksum mismatch)');
  });
});

describe('omc tool-policy show', () => {
  it('describes a catalog policy by name and reads a path as a pack', async () => {
    const lines: string[] = [];
    const out = (line: string) => lines.push(line);
    expect(await toolPolicyShowTarget('block-sudo', { cwd: project, home, out })).toBe(0);
    expect(lines.join('\n')).toContain('enabled: yes');
    expect(await toolPolicyShowTarget(join(tmp, 'no-such-pack'), { cwd: project, home, out })).toBe(1);
    expect(lines.join('\n')).toContain('is not a directory');
    expect(await toolPolicyShowTarget('no-such-policy', { cwd: project, home, out })).toBe(1);
    expect(lines.join('\n')).toContain('unknown policy no-such-policy');
  });
});

describe('tool-policy-draft skill', () => {
  it('is registered in plugin.json and is manual-only', () => {
    const plugin = JSON.parse(readFileSync(join(REPO_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')) as { skills: string[] };
    expect(plugin.skills).toContain('./skills/tool-policy-draft/');
    const skill = readFileSync(join(REPO_ROOT, 'skills', 'tool-policy-draft', 'SKILL.md'), 'utf8');
    expect(skill).toMatch(/^name: tool-policy-draft$/m);
    expect(skill).toMatch(/^disable-model-invocation: true$/m);
  });
});
