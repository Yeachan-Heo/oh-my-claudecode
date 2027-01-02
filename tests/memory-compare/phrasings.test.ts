import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  absoluteCommand,
  buildPrompt,
  commandModel,
  type GenerateOptions,
  generatePhrasings,
  loadQuestions,
  parseAnswer,
  parseArgs,
  type Question,
  questionsSha256,
} from './phrasings.js';

const created: string[] = [];

/** A new temporary folder, resolved so that its path is the one the system reports. Removed after each test. */
function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'phrasings-test-')));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const QUESTIONS: Question[] = [
  { id: 't-1', text: 'first question' },
  { id: 't-2', text: 'second question' },
];

/** The texts numbered in a prompt, in order. */
function numberedTexts(prompt: string): string[] {
  const texts: string[] = [];
  for (const line of prompt.split('\n')) {
    const text = /^\d+\. (.*)$/.exec(line)?.[1];
    if (text !== undefined) texts.push(text);
  }
  return texts;
}

/** A stand-in for the model: four variants per numbered question. */
function answerFor(prompt: string): string {
  return JSON.stringify(numberedTexts(prompt).map(text => [1, 2, 3, 4].map(n => `${text} variant ${n}`)));
}

/** A stand-in for the model that records every prompt it gets. */
function fakeModel(prompts: string[]): (prompt: string) => Promise<string> {
  return async prompt => {
    prompts.push(prompt);
    return answerFor(prompt);
  };
}

function optionsIn(
  dir: string,
  questions: readonly Question[],
  send: (prompt: string) => Promise<string>,
  model = 'model-a',
  batchSize = 2,
): GenerateOptions {
  return {
    questions,
    model,
    batchSize,
    outFile: join(dir, 'phrasings.json'),
    progressFile: join(dir, 'phrasings.progress.json'),
    send,
    log: () => {},
  };
}

/** A question file in the shape of the fixtures, with an entry and an answer that must never reach the model. */
function writeQuestionFile(dir: string, name: string, queries: readonly Record<string, unknown>[]): string {
  const file = join(dir, name);
  writeFileSync(
    file,
    JSON.stringify({
      language: 'pl',
      entries: [{ id: 'pl-e1', body: 'SECRET-BODY', title: 'SECRET-TITLE' }],
      queries,
    }),
  );
  return file;
}

describe('loadQuestions', () => {
  it('keeps only the id and text of each query', () => {
    const dir = tempDir();
    const file = writeQuestionFile(dir, 'pl.json', [
      { id: 'pl-q1', text: 'a question', answer: 'SECRET-ANSWER', expected: ['pl-e1'], split: 'eval' },
    ]);
    expect(loadQuestions([file])).toEqual([{ id: 'pl-q1', text: 'a question' }]);
  });

  it('refuses the same question id in two files', () => {
    const dir = tempDir();
    const first = writeQuestionFile(dir, 'a.json', [{ id: 'dup', text: 'one' }]);
    const second = writeQuestionFile(dir, 'b.json', [{ id: 'dup', text: 'two' }]);
    expect(() => loadQuestions([first, second])).toThrow('not unique');
  });
});

describe('buildPrompt and parseAnswer', () => {
  it('numbers the question texts and holds nothing else of the question', () => {
    const prompt = buildPrompt(['alpha question', 'beta question']);
    expect(numberedTexts(prompt)).toEqual(['alpha question', 'beta question']);
  });

  it('accepts a JSON list wrapped in a code fence', () => {
    const reply = '```json\n[["a one","a two","a three","a four"]]\n```';
    expect(parseAnswer(reply, 1)).toEqual([['a one', 'a two', 'a three', 'a four']]);
  });

  it('refuses a list with the wrong number of items', () => {
    expect(() => parseAnswer(answerFor(buildPrompt(['only one'])), 2)).toThrow('must be a list of 2 items');
  });

  it('refuses an empty phrasing', () => {
    expect(() => parseAnswer('[["a","","c","d"]]', 1)).toThrow('non-empty texts');
  });

  it('keeps the reply text out of the error', () => {
    let message = '';
    try {
      parseAnswer('[["SECRET REPLY"]]', 1);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('SECRET');
  });
});

describe('questionsSha256', () => {
  it('does not depend on the order of the questions', () => {
    expect(questionsSha256([...QUESTIONS].reverse())).toBe(questionsSha256(QUESTIONS));
  });

  it('changes when one question text changes', () => {
    const changed = QUESTIONS.map(question => (question.id === 't-2' ? { ...question, text: 'other' } : question));
    expect(questionsSha256(changed)).not.toBe(questionsSha256(QUESTIONS));
  });
});

describe('generatePhrasings', () => {
  it('sends only question texts, never ids, answers or entries', async () => {
    const dir = tempDir();
    const file = writeQuestionFile(dir, 'pl.json', [
      { id: 'pl-q1', text: 'a question', answer: 'SECRET-ANSWER', expected: ['pl-e1'], split: 'eval' },
      { id: 'pl-q2', text: 'another question', answer: 'SECRET-ANSWER', mustHide: 'pl-e1', split: 'tune' },
    ]);
    const prompts: string[] = [];
    await generatePhrasings(optionsIn(dir, loadQuestions([file]), fakeModel(prompts)));
    const sent = prompts.join('\n');
    expect(numberedTexts(sent)).toEqual(['a question', 'another question']);
    for (const secret of ['SECRET', 'pl-q1', 'pl-q2', 'pl-e1']) expect(sent).not.toContain(secret);
  });

  it('writes the model name, the count, the checksum and four phrasings per question', async () => {
    const dir = tempDir();
    const result = await generatePhrasings(optionsIn(dir, QUESTIONS, fakeModel([])));
    expect(result).toEqual({ status: 'written', batches: 1 });
    const written = JSON.parse(readFileSync(join(dir, 'phrasings.json'), 'utf-8')) as Record<string, unknown>;
    expect(written.model).toBe('model-a');
    expect(written.questions).toBe(2);
    expect(written.questionsSha256).toBe(questionsSha256(QUESTIONS));
    expect(written['t-1']).toEqual([
      'first question variant 1',
      'first question variant 2',
      'first question variant 3',
      'first question variant 4',
    ]);
    expect(existsSync(join(dir, 'phrasings.progress.json'))).toBe(false);
  });

  it('reports the counts before the first prompt is sent', async () => {
    const dir = tempDir();
    const events: string[] = [];
    await generatePhrasings({
      ...optionsIn(dir, QUESTIONS, async prompt => {
        events.push('send');
        return answerFor(prompt);
      }),
      batchSize: 20,
      log: line => {
        events.push(line);
      },
    });
    expect(events[0]).toBe('questions: 2, done: 0, to send: 2, batches: 1, characters: 29');
    expect(events.indexOf('send')).toBeGreaterThan(0);
  });

  it('an up-to-date output sends nothing', async () => {
    const dir = tempDir();
    await generatePhrasings(optionsIn(dir, QUESTIONS, fakeModel([])));
    const prompts: string[] = [];
    const result = await generatePhrasings(optionsIn(dir, QUESTIONS, fakeModel(prompts)));
    expect(result.status).toBe('up-to-date');
    expect(prompts).toEqual([]);
  });

  it('a changed question makes the output stale even when the run stops', async () => {
    const dir = tempDir();
    await generatePhrasings(optionsIn(dir, QUESTIONS, fakeModel([])));
    const changed = QUESTIONS.map(question => (question.id === 't-2' ? { ...question, text: 'changed text' } : question));

    await expect(
      generatePhrasings(
        optionsIn(dir, changed, async () => {
          throw new Error('stopped');
        }),
      ),
    ).rejects.toThrow('stopped');
    expect(existsSync(join(dir, 'phrasings.json'))).toBe(false);

    const prompts: string[] = [];
    const result = await generatePhrasings(optionsIn(dir, changed, fakeModel(prompts)));
    expect(result.status).toBe('written');
    expect(numberedTexts(prompts.join('\n'))).toContain('changed text');
    const written = JSON.parse(readFileSync(join(dir, 'phrasings.json'), 'utf-8')) as Record<string, unknown>;
    expect(written.questionsSha256).toBe(questionsSha256(changed));
  });

  it('a resumed run does not send the finished batches again', async () => {
    const dir = tempDir();
    const questions = ['one question', 'two question', 'three question', 'four question', 'five question'].map(
      (text, index) => ({ id: `r-${index}`, text }),
    );
    let calls = 0;
    await expect(
      generatePhrasings(
        optionsIn(dir, questions, async prompt => {
          calls += 1;
          if (calls === 2) throw new Error('stopped');
          return answerFor(prompt);
        }),
      ),
    ).rejects.toThrow('stopped');

    const prompts: string[] = [];
    await generatePhrasings(optionsIn(dir, questions, fakeModel(prompts)));
    expect(prompts.map(numberedTexts)).toEqual([
      ['three question', 'four question'],
      ['five question'],
    ]);
    expect(existsSync(join(dir, 'phrasings.json'))).toBe(true);
  });

  it('progress of another model is not reused', async () => {
    const dir = tempDir();
    const questions = ['one question', 'two question', 'three question'].map((text, index) => ({
      id: `m-${index}`,
      text,
    }));
    let calls = 0;
    await expect(
      generatePhrasings(
        optionsIn(dir, questions, async prompt => {
          calls += 1;
          if (calls === 2) throw new Error('stopped');
          return answerFor(prompt);
        }),
      ),
    ).rejects.toThrow('stopped');

    const prompts: string[] = [];
    await generatePhrasings(optionsIn(dir, questions, fakeModel(prompts), 'model-b'));
    expect(prompts.flatMap(numberedTexts)).toEqual(['one question', 'two question', 'three question']);
  });
});

describe('absoluteCommand and commandModel', () => {
  it('makes a relative path that exists under the base folder absolute and keeps other words', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'tool.mjs'), '');
    expect(absoluteCommand('node tool.mjs --flag ./missing', dir)).toBe(
      `node "${join(dir, 'tool.mjs')}" --flag ./missing`,
    );
  });

  it('runs the command in the folder it is given', async () => {
    const dir = tempDir();
    const send = commandModel('node -e "process.stdout.write(process.cwd())"', dir);
    expect(await send('prompt')).toBe(dir);
  });
});

describe('parseArgs', () => {
  it('requires a model name and a command', () => {
    expect(() => parseArgs(['--command', 'tool'])).toThrow('usage');
    expect(() => parseArgs(['--model', 'm'])).toThrow('usage');
  });

  it('refuses an unknown flag and a batch that is not a positive whole number', () => {
    expect(() => parseArgs(['--model', 'm', '--command', 'tool', '--lang', 'pl'])).toThrow('usage');
    expect(() => parseArgs(['--model', 'm', '--command', 'tool', '--batch', '0'])).toThrow('whole number');
  });
});
