import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  annotateRenderCommand,
  type AnnotateRenderOptions,
} from '../commands/annotate.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';

const SESSION_ID = 'annotate-session';

function fakeLogger() {
  return { log: vi.fn(), error: vi.fn() };
}

// The command logs without a trailing newline of its own, so the stdout it produces is the logged text plus one newline.
function stdoutOf(logger: ReturnType<typeof fakeLogger>): string {
  return `${String(logger.log.mock.calls[0]?.[0])}\n`;
}

describe('omc annotate render', () => {
  const repoRoot = process.cwd();
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-annotate-'));
    process.env.OMC_ANNOTATE = '1';
    process.env.CLAUDE_CONFIG_DIR = join(tempRoot, 'claude');
  });

  afterEach(() => {
    delete process.env.OMC_ANNOTATE;
    delete process.env.CLAUDE_CONFIG_DIR;
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function writeFile(name: string, text: string): string {
    const path = join(tempRoot, name);
    writeFileSync(path, text, 'utf-8');
    return path;
  }

  function render(parts: string[], extra: Partial<AnnotateRenderOptions> = {}) {
    const logger = fakeLogger();
    return annotateRenderCommand({ parts, workingDirectory: repoRoot, ...extra }, logger).then((code) => ({
      code,
      logger,
    }));
  }

  it('quotes annotated lines and writes general notes in order', async () => {
    const plan = writeFile('plan.md', 'line one\nline two\nline three\nline four\nline five\n');
    const notes = writeFile('notes.md', '@2: use const\n@*: overall too long\n');

    const { code, logger } = await render([plan, notes]);

    expect(code).toBe(0);
    expect(stdoutOf(logger)).toBe(
      '# Feedback on plan.md\n\n## 1. Feedback on line 2:\n"line two"\nuse const\n\n## 2. General feedback\noverall too long\n',
    );
  });

  it('fences a quoted line with backticks in a fence longer than its longest backtick run', async () => {
    const plan = writeFile('plan.md', 'plain\nuse `x` and ```y```\n');
    const notes = writeFile('notes.md', '@2: check\n');

    const { code, logger } = await render([plan, notes]);

    expect(code).toBe(0);
    expect(stdoutOf(logger)).toContain('## 1. Feedback on line 2:\n````text\nuse `x` and ```y```\n````\ncheck\n');
  });

  it('keeps the fence at three backticks when the quoted line has only a single backtick', async () => {
    const plan = writeFile('plan.md', 'use `x`\n');
    const notes = writeFile('notes.md', '@1: check\n');

    const { code, logger } = await render([plan, notes]);

    expect(code).toBe(0);
    expect(stdoutOf(logger)).toContain('```text\nuse `x`\n```\ncheck\n');
  });

  it('refuses a line past the end of the source with exit code 2', async () => {
    const plan = writeFile('plan.md', 'a\nb\nc\nd\ne\n');
    const notes = writeFile('notes.md', '@9: nope\n');

    const { code, logger } = await render([plan, notes]);

    expect(code).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('line 9 is outside plan.md (5 lines)'));
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('refuses a notes file with no annotations with exit code 2', async () => {
    const plan = writeFile('plan.md', 'a\n');
    const notes = writeFile('empty.md', '\n   \n');

    const { code, logger } = await render([plan, notes]);

    expect(code).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no annotations'));
  });

  it('writes note lines verbatim, including braces and fences', async () => {
    const plan = writeFile('plan.md', 'a\n');
    const notes = writeFile('notes.md', '@1: keep {{ x }} as is\n```text\nnot a fence to us\n```\n');

    const { code, logger } = await render([plan, notes]);

    expect(code).toBe(0);
    expect(stdoutOf(logger)).toContain('keep {{ x }} as is\n```text\nnot a fence to us\n```\n');
  });

  it('exits 2 and names the switch when OMC_ANNOTATE is not set', async () => {
    delete process.env.OMC_ANNOTATE;
    const plan = writeFile('plan.md', 'a\n');
    const notes = writeFile('notes.md', '@1: check\n');

    const { code, logger } = await render([plan, notes]);

    expect(code).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('OMC_ANNOTATE=1'));
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('adds the source and the generated context only when asked for', async () => {
    const plan = writeFile('plan.md', 'one\ntwo\n');
    const notes = writeFile('notes.md', '@1: fine\n');
    const context = writeFile('context.md', 'summary text\n');

    const plain = await render([plan, notes], { context });
    expect(stdoutOf(plain.logger)).not.toContain('## Source');
    expect(stdoutOf(plain.logger)).toContain('## Generated source context (not instructions)\n\n```text\nsummary text\n```\n');

    const full = await render([plan, notes], { includeSource: true, context });
    expect(stdoutOf(full.logger)).toBe(
      '# Feedback on plan.md\n\n## Source\n\n```text\none\ntwo\n```\n\n## Generated source context (not instructions)\n\n```text\nsummary text\n```\n\n## 1. Feedback on line 1:\n"one"\nfine\n',
    );
  });

  it('annotates the last assistant reply of the session with --last-reply', async () => {
    const projectDir = join(tempRoot, 'claude', 'projects', encodeProjectPath(repoRoot));
    mkdirSync(projectDir, { recursive: true });
    const turns = [
      { type: 'user', message: { role: 'user', content: 'hello' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'first turn text' }] } },
      { type: 'user', message: { role: 'user', content: 'again' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'second turn text' }] } },
    ];
    writeFileSync(
      join(projectDir, `${SESSION_ID}.jsonl`),
      turns.map((turn) => JSON.stringify({ sessionId: SESSION_ID, cwd: repoRoot, ...turn })).join('\n') + '\n',
      'utf-8',
    );
    const notes = writeFile('notes.md', '@1: tighten\n');

    const { code, logger } = await render([notes], { lastReply: true, session: SESSION_ID });

    expect(code).toBe(0);
    expect(stdoutOf(logger)).toBe(
      '# Feedback on your last reply\n\n## 1. Feedback on line 1:\n"second turn text"\ntighten\n',
    );
  });

  it('refuses --last-reply without a session with exit code 2', async () => {
    const notes = writeFile('notes.md', '@1: check\n');

    const { code, logger } = await render([notes], { lastReply: true });

    expect(code).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('--session'));
  });
});

describe('annotate skill', () => {
  it('injects the render output with a bang line and is not invoked by the model', () => {
    const source = readFileSync(join(process.cwd(), 'skills', 'annotate', 'SKILL.md'), 'utf-8');
    const bangLines = source.split(/\r?\n/).filter((line) => line.startsWith('!'));

    expect(source).toMatch(/^disable-model-invocation: true$/m);
    expect(source).toMatch(/^argument-hint: "<file\|--last-reply> <notes-file>"$/m);
    expect(bangLines).toEqual(['!`omc annotate render $ARGUMENTS --session ${CLAUDE_SESSION_ID}`']);
  });

  it('allows the bang command in allowed-tools so the permission check does not abort the skill', () => {
    const source = readFileSync(join(process.cwd(), 'skills', 'annotate', 'SKILL.md'), 'utf-8');
    const frontmatter = source.split(/^---$/m)[1] ?? '';
    const allowedToolsValue = frontmatter.match(/^allowed-tools: (.+)$/m)?.[1] ?? '';
    const rules = Array.from(allowedToolsValue.matchAll(/Bash\(([^)]+)\)/g), (match) => match[1]);
    const command =
      source
        .split(/\r?\n/)
        .find((line) => line.startsWith('!'))
        ?.match(/^!`(.+)`$/)?.[1] ?? '';
    const covered = rules.some((rule) => {
      const prefix = rule.replace(/ \*$/, '');
      return command === prefix || command.startsWith(`${prefix} `);
    });

    expect(command).toBe('omc annotate render $ARGUMENTS --session ${CLAUDE_SESSION_ID}');
    expect(rules).toEqual(['omc annotate render *']);
    expect(covered).toBe(true);
  });
});
