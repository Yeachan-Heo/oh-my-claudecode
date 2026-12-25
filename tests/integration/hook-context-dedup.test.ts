import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// Context dedup (OMC_CONTEXT_DEDUP=1): a hook skips context it already wrote when the transcript still holds it after the
// last compact_boundary. The transcript records below use the shape of hook_additional_context attachments.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const KEYWORD_SCRIPT = join(REPO_ROOT, 'scripts', 'keyword-detector.mjs');
const RULES_SCRIPT = join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs');
const SKILL_SCRIPT = join(REPO_ROOT, 'scripts', 'skill-injector.mjs');
const HELPER_URL = pathToFileURL(join(REPO_ROOT, 'scripts', 'lib', 'hook-context-dedup.mjs')).href;
const NODE = process.execPath;
const HOMES: string[] = [];

afterAll(() => {
  for (const home of HOMES) rmSync(home, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  HOMES.push(dir);
  return dir;
}

function runHook(script: string, input: Record<string, unknown>, env: Record<string, string> = {}) {
  const home = tempDir('dedup-home-');
  const started = Date.now();
  const raw = execFileSync(NODE, [script], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_CONTEXT_DEDUP: '',
      OMC_JEV_COMPACT_HOST_ATTACHMENTS: '',
      OMC_SESSION_ID: '',
      CLAUDE_PLUGIN_ROOT: '',
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      OMC_STATE_DIR: join(home, 'omc-state'),
      ...env,
    },
    timeout: 60000,
  }).trim();
  return {
    out: JSON.parse(raw) as {
      continue: boolean;
      suppressOutput?: boolean;
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    },
    ms: Date.now() - started,
  };
}

const attachment = (text: string, hookEvent = 'UserPromptSubmit') => JSON.stringify({
  type: 'attachment',
  attachment: { type: 'hook_additional_context', hookEvent, content: [{ type: 'text', text }] },
}) + '\n';
const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary' }) + '\n';

function writeTranscript(name: string, body: string): string {
  const path = join(tempDir('dedup-transcript-'), name);
  writeFileSync(path, body);
  return path;
}

function wikiInput(transcriptPath?: string) {
  const cwd = tempDir('dedup-cwd-');
  execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
  return {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'session-dedup',
    cwd,
    prompt: 'wiki status',
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
  };
}

// The block the hook writes for `wiki status` with the switch off: the text the host would record in the transcript.
function wikiBlock(): string {
  const { out } = runHook(KEYWORD_SCRIPT, wikiInput());
  const text = out.hookSpecificOutput?.additionalContext;
  if (!text?.includes('[MAGIC KEYWORD: WIKI]')) throw new Error('keyword detector did not emit the wiki block');
  return text;
}

const SUPPRESSED = { continue: true, suppressOutput: true };

describe('keyword-detector context dedup', () => {
  const block = wikiBlock();

  it('suppresses a block the transcript already holds after the last boundary', () => {
    const transcript = writeTranscript('same.jsonl', attachment(block));
    const { out } = runHook(KEYWORD_SCRIPT, wikiInput(transcript), { OMC_CONTEXT_DEDUP: '1' });
    expect(out).toEqual(SUPPRESSED);
  });

  it('injects the block again when a compact_boundary follows the attachment', () => {
    const transcript = writeTranscript('boundary.jsonl', attachment(block) + boundary);
    const { out } = runHook(KEYWORD_SCRIPT, wikiInput(transcript), { OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toBe(block);
  });

  it('injects the block when the recorded attachment differs by one character', () => {
    const altered = block.replace('MAGIC KEYWORD', 'MAGIC KEYWORE');
    expect(altered.length).toBe(block.length);
    const transcript = writeTranscript('altered.jsonl', attachment(altered));
    const { out } = runHook(KEYWORD_SCRIPT, wikiInput(transcript), { OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toBe(block);
  });

  it('ignores an attachment recorded for another hook event', () => {
    const transcript = writeTranscript('other-event.jsonl', attachment(block, 'PostToolUse'));
    const { out } = runHook(KEYWORD_SCRIPT, wikiInput(transcript), { OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toBe(block);
  });

  it('always injects the block when the switch is unset', () => {
    const transcript = writeTranscript('unset.jsonl', attachment(block));
    const { out } = runHook(KEYWORD_SCRIPT, wikiInput(transcript));
    expect(out.hookSpecificOutput?.additionalContext).toBe(block);
  });

  it('keeps injecting while OMC_JEV_COMPACT_HOST_ATTACHMENTS=1 even with the switch on', () => {
    const transcript = writeTranscript('jev.jsonl', attachment(block));
    const { out } = runHook(KEYWORD_SCRIPT, wikiInput(transcript), {
      OMC_CONTEXT_DEDUP: '1',
      OMC_JEV_COMPACT_HOST_ATTACHMENTS: '1',
    });
    expect(out.hookSpecificOutput?.additionalContext).toBe(block);
  });

  it('injects the block and finishes quickly when a 9 MiB transcript has no match', () => {
    const line = JSON.stringify({ type: 'message', text: 'x'.repeat(1000) }) + '\n';
    const transcript = writeTranscript('large.jsonl', line.repeat(Math.ceil((9 * 1024 * 1024) / line.length)));
    const { out, ms } = runHook(KEYWORD_SCRIPT, wikiInput(transcript), { OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toBe(block);
    expect(ms).toBeLessThan(30000);
  });
});

describe('keyword-detector mode message dedup', () => {
  // A mode keyword (tdd, deepsearch, analyze, code-review, security-review) writes a fixed message through the path that skips
  // the parts the transcript holds; the skip must cover that message too.
  it('suppresses a mode message the transcript already holds', () => {
    const input = { ...wikiInput(), prompt: 'tdd' };
    const { out: first } = runHook(KEYWORD_SCRIPT, input);
    const message = first.hookSpecificOutput?.additionalContext;
    if (!message) throw new Error('keyword detector did not emit the tdd message');
    const transcript = writeTranscript('mode.jsonl', attachment(message));
    const { out } = runHook(KEYWORD_SCRIPT, { ...input, transcript_path: transcript }, { OMC_CONTEXT_DEDUP: '1' });
    expect(out).toEqual(SUPPRESSED);
  });
});

describe('skill-injector context dedup', () => {
  // One project for the whole describe: the descriptor carries the skill file's absolute path.
  const cwd = tempDir('dedup-skill-');
  mkdirSync(join(cwd, '.omc', 'skills'), { recursive: true });
  writeFileSync(join(cwd, '.omc', 'skills', 'release-notes.md'),
    '---\nname: Release Notes\ntriggers:\n  - release notes\n---\nWrite concise release notes.');

  function skillInput(transcriptPath?: string) {
    return {
      hook_event_name: 'UserPromptSubmit',
      session_id: 'skill-dedup',
      cwd,
      prompt: 'Please prepare release notes.',
      ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
    };
  }

  const skillBlock = (() => {
    const { out } = runHook(SKILL_SCRIPT, skillInput());
    const text = out.hookSpecificOutput?.additionalContext;
    if (!text?.includes('### Release Notes (project)')) throw new Error('skill injector did not emit the learned skill');
    return text;
  })();

  it('suppresses learned skill context that the transcript already holds', () => {
    const transcript = writeTranscript('skill-same.jsonl', attachment(skillBlock));
    const { out } = runHook(SKILL_SCRIPT, skillInput(transcript), { OMC_CONTEXT_DEDUP: '1' });
    expect(out).toEqual(SUPPRESSED);
  });

  it('injects learned skill context again after a compact_boundary', () => {
    const transcript = writeTranscript('skill-boundary.jsonl', attachment(skillBlock) + boundary);
    const { out } = runHook(SKILL_SCRIPT, skillInput(transcript), { OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toBe(skillBlock);
  });
});

describe('post-tool-rules-injector context dedup', () => {
  function rulesProject() {
    const root = tempDir('dedup-rules-');
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, '.claude', 'rules', 'style.md'), '---\nalwaysApply: true\n---\nUse tabs for indentation.');
    return root;
  }

  // The first call stores the rule as injected; the transcript then decides whether the store entry still counts.
  // Both calls share one home, so the store written by the first call is the one the second call reads.
  function firstRead(root: string) {
    const home = tempDir('dedup-rules-home-');
    const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'config'), OMC_STATE_DIR: join(home, 'omc-state') };
    const input = { cwd: root, session_id: 'rules-dedup', tool_name: 'Read', tool_input: { file_path: 'a.js' } };
    const { out } = runHook(RULES_SCRIPT, input, env);
    const text = out.hookSpecificOutput?.additionalContext ?? '';
    if (!text.includes('Use tabs for indentation.')) throw new Error('first read did not inject the rule');
    return { text, env, input };
  }

  // A subagent's hook output goes to its own transcript, <session>/subagents/agent-<agent_id>.jsonl; transcript_path names the main one.
  function subagentRead() {
    const root = rulesProject();
    const dir = tempDir('dedup-subagent-');
    const home = tempDir('dedup-rules-home-');
    const sessionId = 'rules-subagent';
    const main = join(dir, `${sessionId}.jsonl`);
    writeFileSync(main, attachment('Unrelated hook context that is long enough to be read.', 'PostToolUse'));
    const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'config'), OMC_STATE_DIR: join(home, 'omc-state') };
    const input = { cwd: root, session_id: sessionId, agent_id: 'a1', transcript_path: main, tool_name: 'Read', tool_input: { file_path: 'a.js' } };
    const text = runHook(RULES_SCRIPT, input, env).out.hookSpecificOutput?.additionalContext ?? '';
    if (!text.includes('Use tabs for indentation.')) throw new Error('subagent read did not inject the rule');
    return { dir, sessionId, main, env: { ...env, OMC_CONTEXT_DEDUP: '1' }, input, text };
  }

  it('does not inject a rule again in a subagent when its block is in the subagent transcript', () => {
    const { dir, sessionId, env, input, text } = subagentRead();
    mkdirSync(join(dir, sessionId, 'subagents'), { recursive: true });
    writeFileSync(join(dir, sessionId, 'subagents', 'agent-a1.jsonl'), attachment(text, 'PostToolUse'));
    const { out } = runHook(RULES_SCRIPT, input, env);
    expect(out.hookSpecificOutput?.additionalContext).toBeUndefined();
  });

  it('writes a rule again in a subagent when a compact_boundary follows its block in the subagent transcript', () => {
    const { dir, sessionId, main, env, input, text } = subagentRead();
    // The main transcript holds the block with no boundary after it; only the subagent's own transcript has the boundary.
    writeFileSync(main, attachment(text, 'PostToolUse'));
    mkdirSync(join(dir, sessionId, 'subagents'), { recursive: true });
    writeFileSync(join(dir, sessionId, 'subagents', 'agent-a1.jsonl'), attachment(text, 'PostToolUse') + boundary);
    const { out } = runHook(RULES_SCRIPT, input, env);
    expect(out.hookSpecificOutput?.additionalContext).toContain('Use tabs for indentation.');
  });

  it('does not write a rule again in a subagent whose own transcript is missing', () => {
    const { env, input } = subagentRead();
    // The first read of the subagent stored the rule. With no own transcript the stored rule stays stored on every later read.
    expect(runHook(RULES_SCRIPT, input, env).out.hookSpecificOutput?.additionalContext).toBeUndefined();
    expect(runHook(RULES_SCRIPT, input, env).out.hookSpecificOutput?.additionalContext).toBeUndefined();
  });

  it('keeps a stored rule whose body alone is in the transcript, under another header', () => {
    const root = tempDir('dedup-rules-body-');
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    const body = 'Use tabs for indentation, and keep every line under eighty columns.';
    writeFileSync(join(root, '.claude', 'rules', 'style.md'), `---\nalwaysApply: true\n---\n${body}`);
    const home = tempDir('dedup-rules-home-');
    const env = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'config'), OMC_STATE_DIR: join(home, 'omc-state') };
    const input = { cwd: root, session_id: 'rules-body', tool_name: 'Read', tool_input: { file_path: 'a.js' } };
    const first = runHook(RULES_SCRIPT, input, env).out.hookSpecificOutput?.additionalContext ?? '';
    if (!first.includes(body)) throw new Error('first read did not inject the rule');
    const transcript = writeTranscript('rules-body.jsonl', boundary + attachment(`Another header.\n${body}`, 'PostToolUse'));
    const { out } = runHook(RULES_SCRIPT, { ...input, transcript_path: transcript }, { ...env, OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toBeUndefined();
  });

  it('injects a stored rule again when its block is only before the last compact_boundary', () => {
    const root = rulesProject();
    const { text, env, input } = firstRead(root);
    const transcript = writeTranscript('rules-boundary.jsonl', attachment(text, 'PostToolUse') + boundary);
    const { out } = runHook(RULES_SCRIPT, { ...input, transcript_path: transcript }, { ...env, OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toContain('Use tabs for indentation.');
  });

  it('keeps a stored rule whose block is after the last compact_boundary', () => {
    const root = rulesProject();
    const { text, env, input } = firstRead(root);
    const transcript = writeTranscript('rules-kept.jsonl', boundary + attachment(text, 'PostToolUse'));
    const { out } = runHook(RULES_SCRIPT, { ...input, transcript_path: transcript }, { ...env, OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toBeUndefined();
  });

  it('keeps a stored rule whose header is in the transcript when the block was written with other text', () => {
    const root = rulesProject();
    const { text, env, input } = firstRead(root);
    const cleaned = text.replace('Use tabs for indentation.', 'Use tabs for indentation, as cleaned.');
    const transcript = writeTranscript('rules-cleaned.jsonl', boundary + attachment(cleaned, 'PostToolUse'));
    const { out } = runHook(RULES_SCRIPT, { ...input, transcript_path: transcript }, { ...env, OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toBeUndefined();
  });

  it('injects a stored rule again when the transcript holds neither its block nor its header', () => {
    const root = rulesProject();
    const { env, input } = firstRead(root);
    const transcript = writeTranscript('rules-absent.jsonl', boundary + attachment('Unrelated hook context that is long enough to be read.', 'PostToolUse'));
    const { out } = runHook(RULES_SCRIPT, { ...input, transcript_path: transcript }, { ...env, OMC_CONTEXT_DEDUP: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toContain('Use tabs for indentation.');
  });

  it('keeps the stored rule without the switch even when a compact_boundary follows its block', () => {
    const root = rulesProject();
    const { text, env, input } = firstRead(root);
    const transcript = writeTranscript('rules-unset.jsonl', attachment(text, 'PostToolUse') + boundary);
    const { out } = runHook(RULES_SCRIPT, { ...input, transcript_path: transcript }, env);
    expect(out.hookSpecificOutput?.additionalContext).toBeUndefined();
  });
});

describe('historyHasContext helper', () => {
  it('returns false for a part shorter than 40 characters even when the transcript holds it', async () => {
    const { historyHasContext } = await import(HELPER_URL);
    const short = 'short block under forty characters';
    const transcript = writeTranscript('short.jsonl', attachment(short));
    expect(historyHasContext(transcript, short, { hookEvent: 'UserPromptSubmit' })).toBe(false);
  });

  it('returns false when the transcript cannot be read', async () => {
    const { historyHasContext } = await import(HELPER_URL);
    const text = 'a context block that is long enough to be checked';
    expect(historyHasContext(join(tempDir('dedup-missing-'), 'absent.jsonl'), text, { hookEvent: 'UserPromptSubmit' })).toBe(false);
  });

  it('returns false when the match lies beyond maxBytes', async () => {
    const { historyHasContext } = await import(HELPER_URL);
    const text = 'a context block that is long enough to be checked';
    const transcript = writeTranscript('budget.jsonl', attachment(text) + 'x'.repeat(4096) + '\n');
    expect(historyHasContext(transcript, text, { hookEvent: 'UserPromptSubmit', maxBytes: 1024 })).toBe(false);
    expect(historyHasContext(transcript, text, { hookEvent: 'UserPromptSubmit' })).toBe(true);
  });
});
