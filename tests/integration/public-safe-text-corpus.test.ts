/**
 * Contract tests for the public/private text owner (scripts/lib/public-safe-text.mjs).
 *
 * The corpus fixture (tests/fixtures/public-safe-text-corpus.json) and the rule
 * shapes come from loopx (Apache-2.0): loopx/public_safe_text.py and
 * tests/fixtures/public_safe_text_corpus.json. Each row names the signal it
 * exercises; the expected category and reason follow from that signal.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import {
  ALL_CATEGORIES,
  PUBLIC_BOUNDARY_CATEGORIES,
  classifyPrivateText,
} from '../../scripts/lib/public-safe-text.mjs';

interface CorpusSample {
  id: string;
  template?: string;
  value?: string;
  shape: string;
}

interface CorpusLocalPathShape {
  id: string;
  value: string;
  public_safe_local_path: boolean;
  publication_tier_path: boolean;
  classify_path: boolean;
}

interface Corpus {
  schema_version: string;
  contract_signals: Record<string, string>;
  tokens: Record<string, string[]>;
  public_safe: CorpusSample[];
  private_looking: CorpusSample[];
  internal_state_prose: CorpusSample[];
  local_path_shapes: CorpusLocalPathShape[];
}

const corpus = JSON.parse(
  readFileSync(join(process.cwd(), 'tests', 'fixtures', 'public-safe-text-corpus.json'), 'utf8'),
) as Corpus;

const PLACEHOLDER = /\{([A-Z][A-Z_]*)\}/g;

function render(template: string): string {
  return template.replace(PLACEHOLDER, (_, name: string) => {
    if (name in corpus.tokens) return corpus.tokens[name].join('');
    if (name.endsWith('_LOWER') && name.slice(0, -'_LOWER'.length) in corpus.tokens) {
      return corpus.tokens[name.slice(0, -'_LOWER'.length)].join('').toLowerCase();
    }
    throw new Error(`corpus placeholder ${name} has no token definition`);
  });
}

// The reason each contract signal may be answered with (the reason names the arm that owns the signal).
const SIGNAL_REASONS: Record<string, string[]> = {
  assignment_punctuation: [
    'credential-word assignment shape',
    'authorization header/assignment shape',
    'credential-like value shape',
  ],
  plain_assignment_value: ['bearer auth scheme word', 'password word', 'secret word'],
  shaped_value_token: ['credential label carrying a shaped value'],
  quoted_value: ['credential label carrying a quoted value'],
  opaque_value_run: ['credential label carrying a shaped value'],
  unlabeled_secret_shape: ['credential-like value shape', 'basic-auth credential value'],
  non_credential_local_path: ['absolute home-directory path', 'local filesystem path'],
  credential_word_only: ['bearer auth scheme word', 'password word', 'secret word'],
  remote_location_undecided: ['raw remote location URL'],
  non_credential_prose: [],
};

const GROUPS = ['public_safe', 'private_looking', 'internal_state_prose'] as const;

describe('public-safe text corpus', () => {
  it('pins the fixture schema', () => {
    expect(corpus.schema_version).toBe('public_safe_text_corpus_v2');
  });

  it('declares a contract signal for every row and every signal has a row', () => {
    const signals = new Set(Object.keys(corpus.contract_signals));
    const declared = new Set<string>();
    for (const group of GROUPS) {
      for (const sample of corpus[group]) {
        expect(signals.has(sample.shape), sample.id).toBe(true);
        declared.add(sample.shape);
      }
    }
    expect([...declared].sort()).toEqual([...signals].sort());
  });

  it('gives every public_safe row no boundary category, except the remote row, which is a remote location', () => {
    for (const sample of corpus.public_safe) {
      const text = render(sample.template ?? '');
      expect(classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES), sample.id).toEqual([]);
      const all = classifyPrivateText(text, ALL_CATEGORIES);
      if (sample.shape === 'remote_location_undecided') {
        expect(all.map((m) => m.category), sample.id).toEqual(['remote_location']);
        expect(all[0].reason, sample.id).toBe('raw remote location URL');
      } else {
        expect(all, sample.id).toEqual([]);
      }
    }
  });

  it('rejects every private_looking row under the boundary categories with the reason its signal owns', () => {
    for (const sample of corpus.private_looking) {
      const text = render(sample.template ?? '');
      const internal = classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES);
      const all = classifyPrivateText(text, ALL_CATEGORIES);
      expect(internal.length, sample.id).toBeGreaterThan(0);
      expect(all[0].reason, sample.id).toBe(internal[0].reason);
      expect(SIGNAL_REASONS[sample.shape], sample.id).toContain(internal[0].reason);
    }
  });

  it('keeps every internal_state_prose row out of the boundary categories and in credential_word', () => {
    for (const sample of corpus.internal_state_prose) {
      const text = render(sample.template ?? '');
      expect(classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES), sample.id).toEqual([]);
      const all = classifyPrivateText(text, ALL_CATEGORIES);
      expect(all.length, sample.id).toBeGreaterThan(0);
      expect(all[0].category, sample.id).toBe('credential_word');
      expect(SIGNAL_REASONS[sample.shape], sample.id).toContain(all[0].reason);
    }
  });

  it('answers the residual short letter value as credential_word_only', () => {
    const row = corpus.internal_state_prose.find((s) => s.id === 'disclosed_residual_short_letter_value');
    expect(row?.shape).toBe('credential_word_only');
    const all = classifyPrivateText(render(row!.template!), ALL_CATEGORIES);
    expect(all.map((m) => m.category)).toEqual(['credential_word']);
  });

  it('classifies every local path shape the way the corpus pins it', () => {
    for (const shape of corpus.local_path_shapes) {
      expect(classifyPrivateText(shape.value, ALL_CATEGORIES).length > 0, shape.id).toBe(shape.classify_path);
    }
  });

  it('finds under the boundary categories every local path shape the corpus marks for the publication tier', () => {
    const marked = corpus.local_path_shapes.filter((shape) => shape.publication_tier_path);
    expect(marked.length).toBeGreaterThan(0);
    for (const shape of marked) {
      expect(classifyPrivateText(shape.value, PUBLIC_BOUNDARY_CATEGORIES).length, shape.id).toBeGreaterThan(0);
    }
  });
});

describe('classifyPrivateText', () => {
  // Backslashes are built from a char code, so no test string carries a literal UNC prefix.
  const BS = String.fromCharCode(92);

  it('reports a home-directory path as local_path', () => {
    const hits = classifyPrivateText('see /home/ala/proj/x', PUBLIC_BOUNDARY_CATEGORIES);
    expect(hits.map((m) => m.category)).toEqual(['local_path']);
  });

  it('gives an https URL no boundary category, and only remote_location with every category', () => {
    const text = 'see https://example.com/home/docs';
    expect(classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES)).toEqual([]);
    expect(classifyPrivateText(text, ALL_CATEGORIES).map((m) => m.category)).toEqual(['remote_location']);
  });

  it('gives a bare credential word no boundary category, and credential_word with every category', () => {
    const text = 'the Bearer token expired';
    expect(classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES)).toEqual([]);
    expect(classifyPrivateText(text, ALL_CATEGORIES).map((m) => m.category)).toEqual(['credential_word']);
  });

  it('reports a Bearer header with a shaped value as credential', () => {
    const hits = classifyPrivateText('Authorization: Bearer abc123def456ghi789jkl', PUBLIC_BOUNDARY_CATEGORIES);
    expect(hits.map((m) => m.category)).toContain('credential');
  });

  it('returns index and length of the match without the matched text', () => {
    const text = 'see /home/ala/proj/x';
    const [hit] = classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES);
    expect(hit).toEqual({ category: 'local_path', reason: 'local filesystem path', index: 4, length: 16 });
    expect(Object.keys(hit).sort()).toEqual(['category', 'index', 'length', 'reason']);
  });

  it('reports an organization marker only for the configured expressions', () => {
    const text = 'internal ACME-42 notes';
    expect(classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES)).toEqual([]);
    const hits = classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES, { orgMarkers: ['ACME-\\d+'] });
    expect(hits.map((m) => m.category)).toEqual(['org_marker']);
  });

  it.each([
    ['URL userinfo', ['https://', 'user', ':', 'pass', '@', 'host.example.test'].join(''), 'credential'],
    ['GitHub fine-grained token', ['github', '_pat_', '11AAAAAAA0', 'abcdefghijklmnop'].join(''), 'credential'],
    ['AWS access key id', ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join(''), 'credential'],
    ['Anthropic key', ['sk-ant-', 'api03-', 'abcdefghijklmnopqrstuv'].join(''), 'credential'],
    ['OpenAI project key', ['sk-proj-', 'abcdefghijklmnopqrstuv'].join(''), 'credential'],
    ['npm token', ['npm_', 'abcdefghijklmnopqrst1234'].join(''), 'credential'],
    ['JWT', ['eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', '.', 'eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dozjgNryP4J3', 'jVmNHl0w5N'].join(''), 'credential'],
    ['secret access key', ['aws_secret', '_access_key=', 'wJalrXUtnFEMI/', 'K7MDENG'].join(''), 'credential'],
    ['API key', ['OPENAI_API', '_KEY=', '0123456789', 'abcdef0123456789abcdef'].join(''), 'credential'],
    ['ak assignment', ['ak', ': ', 'AB12', 'cd34EF'].join(''), 'credential'],
    ['sk assignment', ['sk', ' = ', 'Xk9', '2mQpLw'].join(''), 'credential'],
    ['access token', ['access', '_token=', 'ya29.a0AfH6', 'SMBxyz123'].join(''), 'credential'],
    ['refresh token', ['refresh', '_token: ', 'ya29.a0AfH6', 'SMBxyz123'].join(''), 'credential'],
    ['UNC share', [BS, BS, 'fileserver', BS, 'share', BS, 'notes.txt'].join(''), 'local_path'],
  ])('reports the %s shape under a boundary category', (_name, text, category) => {
    expect(classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES).map((m) => m.category)).toContain(category);
  });

  it('reports no boundary category for plain code that names a credential key', () => {
    for (const code of ['  token: string;', 'const token = getToken();', 'password: process.env.DB_PASSWORD,', 'password: "Password is required",', 'let token = 0;', 'token = 12345;']) {
      expect(classifyPrivateText(code, PUBLIC_BOUNDARY_CATEGORIES), code).toEqual([]);
    }
  });

  it('reports a PEM private key block as credential', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAabc\n-----END RSA PRIVATE KEY-----';
    expect(classifyPrivateText(pem, PUBLIC_BOUNDARY_CATEGORIES).map((m) => m.category)).toContain('credential');
  });

  it('reports a label followed by a value as credential_label, not credential', () => {
    expect(ALL_CATEGORIES.has('credential_label')).toBe(true);
    expect(classifyPrivateText('token abc123', PUBLIC_BOUNDARY_CATEGORIES).map((m) => m.category)).toEqual([
      'credential_label',
    ]);
  });

  it('classifies a long operator run after a short number in bounded time', () => {
    // `1234`, 5000 `*`, `abcd` is one unquoted value run: the number rule must not backtrack through the operators.
    const text = `token: 1234${'*'.repeat(5000)}abcd`;
    const started = performance.now();
    const hits = classifyPrivateText(text, PUBLIC_BOUNDARY_CATEGORIES);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(hits.map((m) => m.category)).toContain('credential');
  });

  it('returns nothing for a category outside the requested set', () => {
    expect(classifyPrivateText('see /home/ala/proj/x', new Set(['remote_location']))).toEqual([]);
  });
});
