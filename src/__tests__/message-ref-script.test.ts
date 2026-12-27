import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error - plain .mjs module without type declarations
import { replyList } from '../../scripts/lib/message-ref.mjs';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'skill-injector.mjs');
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

// Every record of the conversation has a uuid in a real transcript; one is added where the test does not care.
function writeTranscript(entries: unknown[]) {
  const file = join(makeTempDir('message-ref-transcript-'), 'transcript.jsonl');
  writeFileSync(file, entries.flat().map((entry, index) => JSON.stringify({ uuid: `record-${index}`, ...(entry as object) })).join('\n') + '\n');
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

// Runs the hook as the host does, with a home that holds no learned skills.
function run(prompt: string, transcript?: string, env: NodeJS.ProcessEnv = {}) {
  const configDir = makeTempDir('message-ref-config-');
  const raw = execFileSync(process.execPath, [SCRIPT_PATH], {
    cwd: configDir,
    encoding: 'utf-8',
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt, ...(transcript ? { transcript_path: transcript } : {}) }),
    env: { ...process.env, NODE_ENV: 'test', DISABLE_OMC: '', OMC_SKIP_HOOKS: '', HOME: configDir, USERPROFILE: configDir, CLAUDE_CONFIG_DIR: configDir, OMC_MESSAGE_REF: '1', ...env },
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

  it('quotes a reply from the text entry with that ID on, so a long narration does not push it out', () => {
    const ANSWER = 'eeeeeee5-0000-4000-8000-000000000005';
    const file = writeTranscript([
      reply(OLD, `Narration ${'x'.repeat(5000)}`),
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
      said(ANSWER, 'The final answer.'),
      said('fffffff6-0000-4000-8000-000000000006', 'One more note.'),
      { type: 'system', subtype: 'compact_boundary' },
      reply(LAST, 'Last reply body'),
    ]);
    const ctx = run('#eeeeeee', file).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('<referenced-reply id="eeeeeee">\nThe final answer.\n\nOne more note.\n</referenced-reply>');
    // the ID of the first entry still names the whole reply
    expect(run('#aaaaaaa', file).hookSpecificOutput?.additionalContext).toContain('<referenced-reply id="aaaaaaa">\nNarration x');
  });

  it('does not inject when the prefix matches two replies', () => {
    const file = writeTranscript([
      reply('abcdef01-0000-4000-8000-000000000001', 'one'),
      reply('abcdef02-0000-4000-8000-000000000002', 'two'),
    ]);
    expect(run('#abcdef0', file)).toEqual({ continue: true, suppressOutput: true });
  });

  // A padding record longer than the 8 MiB tail puts the older reply before the tail while the newer reply stays in it.
  function oversizedTranscript(older: string, newer: string) {
    const file = join(makeTempDir('message-ref-oversized-'), 'transcript.jsonl');
    const records = [
      { ...prompt(), uuid: 'u1', parentUuid: null },
      said(older, 'Older reply body', { parentUuid: 'u1' }),
      { type: 'system', uuid: 'pad1', parentUuid: older, content: 'x'.repeat(8 * 1024 * 1024 + 1024) },
      { ...prompt(), uuid: 'u2', parentUuid: 'pad1' },
      said(newer, 'Newer reply body', { parentUuid: 'u2' }),
    ];
    writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    return file;
  }

  it('does not inject when a matching prefix also has a reply before the 8 MiB tail', () => {
    const file = oversizedTranscript('abcdef01-0000-4000-8000-000000000001', 'abcdef02-0000-4000-8000-000000000002');
    expect(run('#abcdef0', file)).toEqual({ continue: true, suppressOutput: true });
  });

  it('resolves a reply before the 8 MiB tail by reading the whole transcript', () => {
    const file = oversizedTranscript(OLD, NEW);
    const ctx = run('#aaaaaaa', file).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('#aaaaaaa is your reply 1 replies ago, the one starting "Older reply body".');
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

  it('names the references after the tenth, and resolves an all-digit id', () => {
    const ids = Array.from({ length: 23 }, (_, index) => `${String(1000000 + index)}0-0000-4000-8000-000000000001`);
    const file = writeTranscript(ids.map(id => reply(id, 'Body')));
    const ctx = run(ids.map(id => `#${id.slice(0, 7)}`).join(' '), file).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('#1000009 is your reply 13 replies ago');
    expect(ctx).toMatch(/Left out, over the limit for one prompt: #1000010, .*#1000019 and 3 more\./);
  });

  it.each(['#ffffff', '#1234567', 'abc#bbbbbbb', 'https://x.test/#bbbbbbb', 'no ref here'])('ignores non-matching prompt %s', prompt => {
    expect(run(prompt, compacted())).toEqual({ continue: true, suppressOutput: true });
  });

  it('blocks #? also without a transcript, or with one that cannot be read', () => {
    expect(run('#?')).toEqual({ decision: 'block', reason: 'No earlier replies in this session.' });
    const unreadable = { prompt: '#?', get transcript_path() { throw new Error('EACCES'); } };
    expect(replyList(unreadable)).toBe('Could not read the earlier replies: EACCES');
  });

  it('leaves out the replies of a branch that was rewound', () => {
    const linked = (entry: Record<string, unknown>, uuid: string, parentUuid: string | null) => ({ ...entry, uuid, parentUuid });
    const file = writeTranscript([
      linked(prompt(), 'u1', null),
      linked(said(OLD, 'Kept reply'), OLD, 'u1'),
      linked(prompt(), 'u2', OLD),
      linked(said(NEW, 'Abandoned reply'), NEW, 'u2'),
      { type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, logicalParentUuid: OLD },
      linked(prompt(), 'u3', 'b1'),
      linked({ type: 'attachment' }, 'a1', 'u3'),
      linked(said(LAST, 'Current reply'), LAST, 'a1'),
    ]);
    const list = run('#?', file).reason ?? '';
    expect(list).toContain('Kept reply');
    expect(list).toContain('Current reply');
    expect(list).not.toContain('Abandoned reply');
    expect(run('#bbbbbbb', file)).toEqual({ continue: true, suppressOutput: true });
    const ctx = run('#aaaaaaa', file).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('your reply 1 replies ago, from before compaction');
  });

  const NOTICE = '<task-notification>\n<status>completed</status>\n</task-notification>';
  it.each([
    ['isMeta record', { ...prompt('injected'), isMeta: true }],
    ['task notification', prompt(NOTICE)],
  ])('does not split a reply at a mid-turn %s, but starts a new one after the turn ended', (_name, injected) => {
    const file = (stopReason: string) => writeTranscript([
      prompt(),
      { type: 'assistant', uuid: NEW, message: { stop_reason: stopReason, content: [{ type: 'text', text: 'First part' }] } },
      injected,
      said(LAST, 'Second part'),
    ]);
    expect(run('#?', file('tool_use')).reason).not.toContain('Second part');
    expect(run('#?', file('end_turn')).reason).toContain('#ccccccc  Second part');
  });

  it('keeps the injected text within 9500 characters and names what it left out', () => {
    const ids = ['a', 'b', 'c', 'd'].map(letter => `${letter.repeat(7)}1-0000-4000-8000-000000000001`);
    const file = writeTranscript([
      ...ids.map((id, index) => reply(id, String(index).repeat(6000))),
      { type: 'system', subtype: 'compact_boundary' },
      reply(LAST.replace('ccccccc3', 'eeeeeee3'), 'Last reply body'),
    ]);
    const ctx = run(`#aaaaaaa #bbbbbbb #ccccccc #ddddddd #eeeeeee`, file).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx.length).toBeLessThanOrEqual(9500);
    expect(ctx).toContain('[cut at 4000 characters]');
    expect(ctx.match(/\[cut at \d+ characters\]\n<\/referenced-reply>/g)).toHaveLength(3);
    expect(ctx).toContain('#eeeeeee is your last reply');
    expect(ctx).toContain("Left out, over the limit for one prompt: #ddddddd.");
  });

  it('shares the 9500-character budget with top-of-mind and names the references it left out', () => {
    const ids = ['a', 'b', 'c', 'd'].map(letter => `${letter.repeat(7)}1-0000-4000-8000-000000000001`);
    const file = writeTranscript([
      ...ids.map((id, index) => reply(id, String(index).repeat(6000))),
      { type: 'system', subtype: 'compact_boundary' },
      reply(LAST.replace('ccccccc3', 'eeeeeee3'), 'Last reply body'),
    ]);
    const ctx = run(`#aaaaaaa #bbbbbbb #ccccccc #ddddddd #eeeeeee`, file, {
      OMC_TOP_OF_MIND_TEXT: `TOP-OF-MIND-RULE ${'T'.repeat(5000)}`,
      OMC_TOP_OF_MIND_MAX_CHARS: '4000',
    }).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx.length).toBeLessThanOrEqual(9500);
    expect(ctx.startsWith('<top-of-mind>\nTOP-OF-MIND-RULE ')).toBe(true);
    expect(ctx.indexOf('[message-ref]')).toBeGreaterThan(ctx.indexOf('</top-of-mind>'));
    expect(ctx).toContain('[cut at 4000 characters]');
    expect(ctx).toContain('#eeeeeee is your last reply');
    expect(ctx).toContain('Left out, over the limit for one prompt: #ccccccc, #ddddddd.');
  });

  it.each([
    ['OMC_MESSAGE_REF is not set', { OMC_MESSAGE_REF: '' }],
    ['OMC_SKIP_HOOKS has message-ref', { OMC_SKIP_HOOKS: 'other,message-ref' }],
    ['OMC_SKIP_HOOKS has skill-injector', { OMC_SKIP_HOOKS: 'skill-injector' }],
    ['DISABLE_OMC=1', { DISABLE_OMC: '1' }],
  ])('does nothing when %s', (_name, env) => {
    for (const text of ['#?', 'see #aaaaaaa1']) {
      const out = run(text, compacted(), env);
      expect(out.continue).toBe(true);
      expect(out.hookSpecificOutput).toBeUndefined();
    }
  });
});
