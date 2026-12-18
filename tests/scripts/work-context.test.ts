import { describe, expect, it } from 'vitest';
import { detectWorkContext } from '../../scripts/lib/work-context.mjs';

const REPORT_PROMPT = 'Napisz raport badawczy z podsumowaniem literatury';

describe('detectWorkContext', () => {
  it('reads a Polish knowledge prompt with document files as knowledge with high confidence', () => {
    const result = detectWorkContext({ prompt: REPORT_PROMPT, files: ['docs/a.md', 'docs/b.pdf'], state: 'auto' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('high');
    expect(result.signals.knowledge_terms).toEqual(expect.arrayContaining(['raport', 'literatury']));
    expect(result.signals.dev_terms).toEqual([]);
    expect(result.signals.explicit_override).toBe(false);
  });

  it('lets an explicit dev state win over the prompt and the files', () => {
    const result = detectWorkContext({ prompt: REPORT_PROMPT, files: ['package.json'], state: 'dev' });

    expect(result.context).toBe('dev');
    expect(result.signals.explicit_override).toBe(true);
  });

  it('takes the override argument before the stored state', () => {
    const result = detectWorkContext({ prompt: 'fix the failing test', files: ['package.json'], state: 'dev', override: 'knowledge' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('high');
    expect(result.signals.explicit_override).toBe(true);
  });

  it('reads two knowledge terms in the prompt as knowledge with medium confidence', () => {
    const result = detectWorkContext({ prompt: 'summarize the interviews', files: [], state: 'auto' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('medium');
    expect(result.signals.knowledge_terms).toEqual(expect.arrayContaining(['summarize', 'interviews']));
  });

  it('reads three dev terms in the prompt as dev with high confidence', () => {
    const result = detectWorkContext({ prompt: 'fix the failing test in the api endpoint', files: [], state: 'auto' });

    expect(result.context).toBe('dev');
    expect(result.confidence).toBe('high');
    expect(result.signals.dev_terms).toEqual(expect.arrayContaining(['test', 'api', 'endpoint']));
  });

  it('matches whole words only, so "latest" and "capital" are not dev or knowledge terms', () => {
    const result = detectWorkContext({ prompt: 'the latest capital report', files: [], state: 'auto' });

    expect(result.signals.dev_terms).toEqual([]);
    expect(result.signals.knowledge_terms).toEqual(['report']);
  });

  it('uses the project files when the prompt does not decide', () => {
    const result = detectWorkContext({ prompt: '', files: ['notes/a.md', 'notes/b.md', 'notes/c.docx'], state: 'auto' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('medium');
    expect(result.signals.doc_files).toBe(3);
    expect(result.signals.code_files).toBe(0);
  });

  it('lets a root package manifest keep the context at dev even with markdown files', () => {
    const result = detectWorkContext({ prompt: '', files: ['package.json', 'docs/a.md'], state: 'auto' });

    expect(result.context).toBe('dev');
    expect(result.confidence).toBe('low');
    expect(result.signals.manifests).toEqual(['package.json']);
  });

  it('defaults to dev with low confidence when nothing points either way', () => {
    const result = detectWorkContext({});

    expect(result).toEqual({
      context: 'dev',
      confidence: 'low',
      signals: {
        explicit_override: false,
        knowledge_terms: [],
        dev_terms: [],
        manifests: [],
        doc_files: 0,
        code_files: 0,
      },
    });
  });
});
