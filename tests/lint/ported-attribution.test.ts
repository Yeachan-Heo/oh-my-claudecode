import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');
const NOTICE = readFileSync(join(REPO_ROOT, 'NOTICE-qwen-code.md'), 'utf8');
const CREDITS = readFileSync(join(REPO_ROOT, 'docs', 'CREDITS.md'), 'utf8');
const PACKAGE = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { files: string[] };

// A file carries a qwen-code credit when its frontmatter names the qwen-code repository or its header says it is
// adapted from qwen-code. The Apache-2.0 licence alone does not: skills from other Apache-2.0 projects are credited
// in docs/CREDITS.md.
const APACHE_CREDIT = /^\s*url: "https:\/\/github\.com\/QwenLM\/qwen-code"\s*$|^# Adapted from qwen-code/m;

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

// Rows of the NOTICE table: `| \`<adapted file>\` | \`<upstream path>\` |`.
const ADAPTED = [...NOTICE.matchAll(/^\| `(skills\/[^`]+)` \| `([^`]+)` \|$/gm)].map((match) => ({
  file: match[1],
  upstream: match[2],
}));

const SCRIPTS = ADAPTED.filter((entry) => /\.(py|sh)$/.test(entry.file));

describe('NOTICE-qwen-code.md', () => {
  it('lists adapted files', () => {
    expect(SCRIPTS.length).toBeGreaterThan(0);
  });

  it.each(SCRIPTS)('keeps the qwen-code header and upstream path in $file', ({ file, upstream }) => {
    const text = readFileSync(join(REPO_ROOT, file), 'utf8');
    expect(text).toContain('# Adapted from qwen-code (Apache-2.0), see NOTICE-qwen-code.md.');
    expect(text).toContain(`# Source: .qwen/skills/${upstream}`);
  });

  it.each(ADAPTED)('names no target-code origin in $file', ({ file }) => {
    expect(readFileSync(join(REPO_ROOT, file), 'utf8')).not.toMatch(/target-code|\.target\//);
  });

  it('names no target-code origin in itself', () => {
    expect(NOTICE).not.toMatch(/target-code|\.target\//);
  });
});

// Markdown references adapted from qwen-code carry no header, so the NOTICE table is their only attribution.
const DERIVED_REFERENCES = [
  ['skills/repo-hygiene/references/scan.md', 'repo-hygiene/references/scan.md'],
  ['skills/repo-hygiene/references/fix.md', 'repo-hygiene/references/fix.md'],
  ['skills/find-simplifications/references/survey.md', 'find-simplifications/references/survey.md'],
  ['skills/find-simplifications/references/land.md', 'find-simplifications/references/land.md'],
] as const;

describe('NOTICE-qwen-code.md other ported sources', () => {
  it.each([
    ['https://github.com/openclaw/openclaw', 'Copyright (c) 2026 OpenClaw Foundation'],
    ['https://github.com/Yeachan-Heo/oh-my-codex', 'Copyright (c) 2026 Yeachan-Heo'],
  ])('names the repository %s with its MIT licence and copyright line', (repo, copyright) => {
    expect(NOTICE).toContain(repo);
    expect(NOTICE).toContain(copyright);
    expect(NOTICE).toContain('MIT');
  });
});

// oh-my-pi text is carried into skills/prompt-craft. Its MIT licence needs the three copyright lines and the permission text.
const OMP_COPYRIGHT_LINES = [
  'Copyright (c) 2025 Mario Zechner',
  'Copyright (c) 2025-2026 Can Bölük',
  'Copyright (c) 2026 Stencil Labs, Inc.',
];
const OMP_ROW = NOTICE.split('\n').find((line) => line.startsWith('| oh-my-pi (Stencil Labs) |')) ?? '';
const OMP_SECTION = NOTICE.split(/^(?=## )/m).find((part) => part.startsWith('## MIT License text (oh-my-pi)')) ?? '';

describe('NOTICE-qwen-code.md oh-my-pi attribution', () => {
  it('names the oh-my-pi repository under the MIT licence', () => {
    expect(NOTICE).toContain('https://github.com/can1357/oh-my-pi');
    expect(NOTICE).toContain('MIT');
  });

  it.each(OMP_COPYRIGHT_LINES)('keeps the copyright line "%s" in the table row and in the section', (line) => {
    expect(OMP_ROW).toContain(line);
    expect(OMP_SECTION).toContain(line);
  });

  it('keeps the MIT permission text in the oh-my-pi section', () => {
    expect(OMP_SECTION).toContain('Permission is hereby granted, free of charge, to any person obtaining a copy');
    expect(OMP_SECTION).toContain('The above copyright notice and this permission notice shall be included in all');
  });
});

describe('NOTICE-qwen-code.md derived references', () => {
  it.each(DERIVED_REFERENCES)('lists %s with its upstream path', (file, upstream) => {
    expect(ADAPTED).toContainEqual({ file, upstream });
  });
});

describe('NOTICE-qwen-code.md reference notices', () => {
  // The NOTICE table is the attribution index; a reader who opens one adapted reference must also see the notice in it.
  it.each(ADAPTED.filter((entry) => entry.file.includes('/references/')))('marks $file as modified in the file itself', ({ file }) => {
    expect(readFileSync(join(REPO_ROOT, file), 'utf8')).toContain('<!-- Adapted from qwen-code (Apache-2.0), modified; see NOTICE-qwen-code.md. -->');
  });
});

describe('NOTICE-qwen-code.md coverage', () => {
  it('lists every Markdown file under the five ported skills, header or not', () => {
    const listed = new Set(ADAPTED.map((entry) => entry.file));
    for (const skill of ['agent-reproduce-align', 'agent-reproduce-feature', 'repo-hygiene', 'find-simplifications', 'docs-audit']) {
      for (const path of filesUnder(join(REPO_ROOT, 'skills', skill))) {
        if (!path.endsWith('.md')) continue;
        const rel = relative(REPO_ROOT, path).split(sep).join('/');
        expect(listed.has(rel), `${rel} has no NOTICE row`).toBe(true);
      }
    }
  });

  it('ships in the npm package, so the attribution reaches installs that carry the scripts', () => {
    expect(PACKAGE.files).toContain('NOTICE-qwen-code.md');
  });

  it('ships the Apache-2.0 License text in the npm package, and NOTICE names it', () => {
    expect(PACKAGE.files).toContain('LICENSES/Apache-2.0.txt');
    const license = readFileSync(join(REPO_ROOT, 'LICENSES', 'Apache-2.0.txt'), 'utf8');
    expect(license).toContain('Apache License');
    expect(license).toContain('Version 2.0, January 2004');
    expect(NOTICE).toContain('LICENSES/Apache-2.0.txt');
  });

  it('names the two copyright holders in the upstream LICENSE appendix and drops the claim that none exists', () => {
    expect(NOTICE).toContain('Copyright 2025 Google LLC');
    expect(NOTICE).toContain('Copyright 2025 Qwen');
    expect(NOTICE).not.toMatch(/none found|has no copyright line/);
    expect(NOTICE).toContain('## Modified files');
  });

  it.each(ADAPTED)('says that $file was modified', ({ file }) => {
    expect(NOTICE).toContain(`- \`${file}\`: modified`);
  });

  it('lists every skill file that carries a qwen-code credit', () => {
    const listed = new Set(ADAPTED.map((entry) => entry.file));
    const credited = filesUnder(join(REPO_ROOT, 'skills'))
      .filter((path) => /\.(md|py|sh)$/.test(path))
      .filter((path) => APACHE_CREDIT.test(readFileSync(path, 'utf8')))
      .map((path) => relative(REPO_ROOT, path).split(sep).join('/'));
    expect(credited.length).toBeGreaterThan(0);
    for (const file of credited) {
      expect(listed.has(file), `${file} carries a qwen-code credit but has no NOTICE row`).toBe(true);
    }
  });
});

describe('docs/CREDITS.md', () => {
  it.each([
    'adversarial-qa',
    'agent-reproduce-feature',
    'agent-reproduce-align',
    'find-simplifications',
    'prompt-craft',
    'refactor',
    'repo-hygiene',
    'tech-debt-audit',
    'test-audit',
  ])('has a row for the %s skill', (name) => {
    expect(CREDITS).toMatch(new RegExp(`^\\| \`${name}\` skill \\|`, 'm'));
  });
});
