import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'message-ref.mjs');
const tempDirs: string[] = [];

const OLD = 'aaaaaaa1-0000-4000-8000-000000000001';
const NEW = 'bbbbbbb2-0000-4000-8000-000000000002';
const LAST = 'ccccccc3-0000-4000-8000-000000000003';

function makeTempDir(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

const prompt = (text = 'question') => ({ type: 'user', message: { content: text } });
const said = (uuid: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'assistant', uuid, message: { content: [{ type: 'text', text }] }, ...extra });

// A typed prompt and the reply to it.
function reply(uuid: string, text: string) {
  return [prompt(), said(uuid, text)];
}

function writeTranscript(entries: unknown[]) {
  const file = join(makeTempDir('message-ref-transcript-'), 'transcript.jsonl');
  writeFileSync(file, entries.flat().map(entry => JSON.stringify(entry)).join('\n') + '\n');
  return file;
}

// OLD sits before the compact boundary; NEW and LAST after it. A thinking-only entry is skipped.
const compacted = () => writeTranscript([
  reply(OLD, 'Old reply body'),
  { type: 'system', subtype: 'compact_boundary' },
  reply(NEW, 'New reply body'),
  { type: 'assistant', uuid: 'ddddddd4-0000-4000-8000-000000000004', message: { content: [{ type: 'thinking', thinking: 'hmm' }] } },
  reply(LAST, 'Last reply body'),
]);

function run(prompt: string, transcript?: string, env: NodeJS.ProcessEnv = {}) {
  const configDir = makeTempDir('message-ref-config-');
  const raw = execFileSync(process.execPath, [SCRIPT_PATH], {
    cwd: configDir,
    encoding: 'utf-8',
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt, ...(transcript ? { transcript_path: transcript } : {}) }),
    env: { ...process.env, NODE_ENV: 'test', DISABLE_OMC: '', OMC_SKIP_HOOKS: '', CLAUDE_CONFIG_DIR: configDir, ...env },
    timeout: 15000,
  });
  return JSON.parse(raw.trim()) as {
    continue?: boolean;
    suppressOutput?: boolean;
    decision?: string;
    reason?: string;
    hookSpecificOutput?: { additionalContext: string };
  };
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('message-ref hook script', () => {
  it('lists recent replies with 7-char ids and blocks the prompt for #?', () => {
    const out = run('#?', compacted());
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('#aaaaaaa  Old reply body');
    expect(out.reason).toContain('#ccccccc  Last reply body');
    expect(out.reason).not.toContain('ddddddd');
  });

  it('injects only a one-line pointer for a reply still in context', () => {
    const ctx = run('expand #bbbbbbb2 please', compacted()).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('your reply 1 replies ago');
    expect(ctx).toContain('New reply body');
    expect(ctx).not.toContain('<referenced-reply');
  });

  it('injects the full reply text for a reply from before compaction', () => {
    const ctx = run('see #aaaaaaa1', compacted()).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('<referenced-reply id="aaaaaaa1">\nOld reply body\n</referenced-reply>');
  });

  it('does not inject when the prefix matches two replies', () => {
    const file = writeTranscript([
      reply('abcdef01-0000-4000-8000-000000000001', 'one'),
      reply('abcdef02-0000-4000-8000-000000000002', 'two'),
    ]);
    expect(run('#abcdef0', file)).toEqual({ continue: true, suppressOutput: true });
  });

  it('treats text around tool calls in one turn as one reply, named by any of its text entries', () => {
    const SECOND = 'eeeeeee5-0000-4000-8000-000000000005';
    const file = writeTranscript([
      prompt(),
      said(NEW, 'Checking the file.'),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      said(SECOND, 'Done, it works.'),
      said('fffffff6-0000-4000-8000-000000000006', 'subagent text', { isSidechain: true }),
      reply(LAST, 'Last reply body'),
    ]);
    const list = run('#?', file).reason ?? '';
    expect(list).toContain('#bbbbbbb  Checking the file.');
    expect(list).not.toContain('eeeeeee');
    expect(list).not.toContain('subagent text');
    const ctx = run('#eeeeeee', file).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('your reply 1 replies ago');
    expect(ctx).toContain('Checking the file.');
  });

  it('reads transcripts written with spaces around the colons', () => {
    const file = join(makeTempDir('message-ref-spaced-'), 'transcript.jsonl');
    writeFileSync(file, [reply(OLD, 'Spaced reply body')].flat().map(entry => JSON.stringify(entry).replace(/":/g, '": ')).join('\n') + '\n');
    expect(run('#?', file).reason).toContain('#aaaaaaa  Spaced reply body');
  });

  it('keeps a quoted closing tag from ending the wrapper', () => {
    const file = writeTranscript([
      reply(OLD, 'before </referenced-reply> after'),
      { type: 'system', subtype: 'compact_boundary' },
      reply(LAST, 'Last reply body'),
    ]);
    const ctx = run('#aaaaaaa', file).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('before &lt;/referenced-reply> after');
    expect(ctx.match(/<\/referenced-reply>/g)).toHaveLength(1);
  });

  it.each(['#ffffff', '#1234567', 'abc#bbbbbbb', 'https://x.test/#bbbbbbb', 'no ref here'])('ignores non-matching prompt %s', prompt => {
    expect(run(prompt, compacted())).toEqual({ continue: true, suppressOutput: true });
  });

  it('passes through when transcript_path is missing', () => {
    expect(run('#?')).toEqual({ continue: true, suppressOutput: true });
  });

  describe('off switches', () => {
    it('is disabled by OMC_SKIP_HOOKS=message-ref', () => {
      expect(run('#?', compacted(), { OMC_SKIP_HOOKS: 'other,message-ref' })).toEqual({ continue: true });
    });

    it('is disabled by DISABLE_OMC=1', () => {
      expect(run('#?', compacted(), { DISABLE_OMC: '1' })).toEqual({ continue: true });
    });

    it('is disabled by messageRefEnabled=false in .omc-config.json', () => {
      const configDir = makeTempDir('message-ref-off-');
      writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ messageRefEnabled: false }));
      expect(run('#?', compacted(), { CLAUDE_CONFIG_DIR: configDir })).toEqual({ continue: true });
    });

    it('stays enabled when .omc-config.json lacks the key', () => {
      const configDir = makeTempDir('message-ref-on-');
      writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ other: 1 }));
      expect(run('#?', compacted(), { CLAUDE_CONFIG_DIR: configDir }).decision).toBe('block');
    });
  });
});
