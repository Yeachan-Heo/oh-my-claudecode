/**
 * Documentation target checks (PR06 of the simplification series).
 *
 *  (a) every /oh-my-claudecode:<x> in README.md, docs/REFERENCE.md,
 *      docs/GETTING-STARTED.md, docs/shared/** and docs/CLAUDE.md names a
 *      shipped skill, command or frontmatter alias;
 *  (b) no bare /<name> appears for a name retired in 5.0.0 (list in docs/CLAUDE.md);
 *  (c) every relative link in README.md and docs/**\/*.md points to an existing
 *      file or directory and, for markdown targets, to an existing heading or anchor;
 *  (d) in skills/<name>/**\/*.md and agents/*.md: /oh-my-claudecode:<x> and
 *      subagent_type="oh-my-claudecode:<x>" name a shipped skill, command, alias or
 *      agent file (a name is an error only when it exists in neither set);
 *      Skill("oh-my-claudecode:<x>") names a shipped skill;
 *  (e) in agents/*.md: a bare "(<x>)" on a "not responsible for" line and a
 *      hyphenated "escalate to <x>" / "route to <x>" name an agent file.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const DOCS = join(REPO_ROOT, 'docs');

function walkMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdown(full));
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out.sort();
}

function relToRoot(abs: string): string {
  return abs.slice(REPO_ROOT.length + 1);
}

/** Lines of a markdown file with fenced code blocks blanked. */
function linesOutsideFences(text: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      out.push('');
      continue;
    }
    if (m) {
      fence = m[1];
      out.push('');
      continue;
    }
    out.push(line);
  }
  return out;
}

/** GitHub heading slug: lowercase, drop punctuation, spaces become hyphens. */
function slugify(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

const anchorCache = new Map<string, Set<string>>();

function anchorsOf(absPath: string): Set<string> {
  const cached = anchorCache.get(absPath);
  if (cached) return cached;
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of linesOutsideFences(readFileSync(absPath, 'utf8'))) {
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const base = slugify(heading[1]);
      const n = seen.get(base) ?? 0;
      anchors.add(n === 0 ? base : `${base}-${n}`);
      seen.set(base, n + 1);
    }
    for (const a of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(a[1]);
    for (const a of line.matchAll(/\sid="([^"]+)"/g)) anchors.add(a[1]);
  }
  anchorCache.set(absPath, anchors);
  return anchors;
}

/** Names a shipped skill may be invoked by: directory, frontmatter name or alias. */
function shippedSkillNames(): Set<string> {
  const names = new Set<string>();
  const skillsDir = join(REPO_ROOT, 'skills');
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    const skillPath = join(skillsDir, entry.name, 'SKILL.md');
    if (!entry.isDirectory() || !existsSync(skillPath)) continue;
    names.add(entry.name);
    const fm = /^---\n([\s\S]*?)\n---/.exec(readFileSync(skillPath, 'utf8'))?.[1] ?? '';
    const name = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim();
    if (name) names.add(name);
    const aliases = /^aliases:\s*\[(.*)\]/m.exec(fm)?.[1];
    if (aliases) {
      for (const alias of aliases.split(',').map((s) => s.trim()).filter(Boolean)) names.add(alias);
    }
  }
  return names;
}

/** Names a /oh-my-claudecode:<x> reference may resolve to. */
function shippedNames(): Set<string> {
  const names = shippedSkillNames();
  const commandsDir = join(REPO_ROOT, 'commands');
  for (const file of readdirSync(commandsDir)) {
    if (file.endsWith('.md')) names.add(file.replace(/\.md$/, ''));
  }
  return names;
}

function referenceProblemsOnLine(
  line: string,
  skillNames: Set<string>,
  knownNames: Set<string>,
): string[] {
  const problems: string[] = [];
  for (const m of line.matchAll(/\/oh-my-claudecode:([a-z0-9][a-z0-9-]*)/g)) {
    if (!knownNames.has(m[1])) problems.push(`/oh-my-claudecode:${m[1]}`);
  }
  for (const m of line.matchAll(/Skill\("oh-my-claudecode:([a-z0-9][a-z0-9-]*)"\)/g)) {
    if (!skillNames.has(m[1])) problems.push(`Skill("oh-my-claudecode:${m[1]}")`);
  }
  for (const m of line.matchAll(/subagent_type="oh-my-claudecode:([a-z0-9][a-z0-9-]*)"/g)) {
    if (!knownNames.has(m[1])) problems.push(`subagent_type="oh-my-claudecode:${m[1]}"`);
  }
  return problems;
}

/** Names retired in 5.0.0, from the canonical sentence in docs/CLAUDE.md. */
function retiredNames(): Set<string> {
  const doc = readFileSync(join(DOCS, 'CLAUDE.md'), 'utf8');
  const match = doc.match(/\*\*Retired in 5\.0\.0 \(removed, not aliased\):\*\* ([^.]+)\./);
  expect(match, 'docs/CLAUDE.md must keep the canonical 5.0.0 retired list').not.toBeNull();
  return new Set(
    match![1]
      .split(',')
      .map((name) => name.trim().replace(/`/g, ''))
      .filter(Boolean),
  );
}

describe('documentation targets (PR06)', () => {
  const scopeFiles = [
    join(REPO_ROOT, 'README.md'),
    join(DOCS, 'REFERENCE.md'),
    join(DOCS, 'GETTING-STARTED.md'),
    join(DOCS, 'CLAUDE.md'),
    ...walkMarkdown(join(DOCS, 'shared')),
  ];

  it('(a) every /oh-my-claudecode:<x> names a shipped skill, command or alias', () => {
    const names = shippedNames();
    const problems: string[] = [];
    for (const file of scopeFiles) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const m of line.matchAll(/\/oh-my-claudecode:([a-z0-9][a-z0-9-]*)/g)) {
            if (!names.has(m[1])) problems.push(`${relToRoot(file)}:${i + 1} /oh-my-claudecode:${m[1]}`);
          }
        });
    }
    expect(problems).toEqual([]);
  });

  it('(b) no bare /<name> for a name retired in 5.0.0', () => {
    const retired = retiredNames();
    expect(retired.size).toBeGreaterThanOrEqual(15);
    const problems: string[] = [];
    for (const file of scopeFiles) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const name of retired) {
            const re = new RegExp(`(^|[^\\w/:.-])/${name}(?![\\w-])`);
            if (re.test(line)) problems.push(`${relToRoot(file)}:${i + 1} /${name}`);
          }
        });
    }
    expect(problems).toEqual([]);
  });

  it('(c) every relative link in README.md and docs/**/*.md resolves to a file and heading', () => {
    const files = [join(REPO_ROOT, 'README.md'), ...walkMarkdown(DOCS)];
    const problems: string[] = [];
    for (const file of files) {
      linesOutsideFences(readFileSync(file, 'utf8')).forEach((rawLine, i) => {
        // Inline code is not a link.
        const line = rawLine.replace(/`[^`]*`/g, (s) => ' '.repeat(s.length));
        for (const m of line.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
          const target = m[1].replace(/^<|>$/g, '');
          if (/^(https?:|mailto:|tel:|data:)/i.test(target)) continue;
          const hashAt = target.indexOf('#');
          const pathPart = hashAt >= 0 ? target.slice(0, hashAt) : target;
          const fragment = hashAt >= 0 ? decodeURIComponent(target.slice(hashAt + 1)) : null;
          let targetAbs = file;
          if (pathPart) {
            targetAbs = resolve(dirname(file), decodeURIComponent(pathPart));
            if (!existsSync(targetAbs)) {
              problems.push(`${relToRoot(file)}:${i + 1} missing ${target}`);
              continue;
            }
            if (statSync(targetAbs).isDirectory()) continue;
          }
          if (fragment && targetAbs.endsWith('.md') && !anchorsOf(targetAbs).has(fragment)) {
            problems.push(`${relToRoot(file)}:${i + 1} missing #${fragment} in ${relToRoot(targetAbs)}`);
          }
        }
      });
    }
    expect(problems).toEqual([]);
  });

  it('(d) skill and agent references resolve (skills/<name>/ and agents/*.md)', () => {
    const skillNames = shippedSkillNames();
    const agentDir = join(REPO_ROOT, 'agents');
    const agentFiles = readdirSync(agentDir).filter((f) => f.endsWith('.md'));
    const agentNames = new Set(agentFiles.map((f) => f.replace(/\.md$/, '')));
    const knownNames = new Set([...shippedNames(), ...agentNames]);
    const skillsDir = join(REPO_ROOT, 'skills');
    const files = [
      ...readdirSync(skillsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) => walkMarkdown(join(skillsDir, entry.name))),
      ...agentFiles.map((f) => join(agentDir, f)),
    ];
    const problems: string[] = [];
    for (const file of files) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const where = `${relToRoot(file)}:${i + 1}`;
          for (const problem of referenceProblemsOnLine(line, skillNames, knownNames)) {
            problems.push(`${where} ${problem}`);
          }
        });
    }
    expect(problems).toEqual([]);
  });

  it('(e) agent hand-offs by bare name resolve to a file in agents/', () => {
    const agentDir = join(REPO_ROOT, 'agents');
    const agentFiles = readdirSync(agentDir).filter((f) => f.endsWith('.md'));
    const agentNames = new Set(agentFiles.map((f) => f.replace(/\.md$/, '')));
    const problems: string[] = [];
    for (const file of agentFiles) {
      readFileSync(join(agentDir, file), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const names = [
            ...(/not responsible for/i.test(line) ? line.matchAll(/\(([a-z]+(?:-[a-z]+)*)\)/g) : []),
            ...line.matchAll(/\b(?:escalate|route) to ([a-z]+(?:-[a-z]+)+)/gi),
          ].map((m) => m[1]);
          for (const name of names) {
            if (!agentNames.has(name)) problems.push(`agents/${file}:${i + 1} ${name}`);
          }
        });
    }
    expect(problems).toEqual([]);
  });

  it('(d) Skill() rejects command-only names', () => {
    const skillNames = shippedSkillNames();
    const knownNames = shippedNames();
    expect(knownNames.has('compact'), 'commands/compact.md should be a shipped command').toBe(true);
    expect(skillNames.has('compact'), 'compact is a command, not a shipped skill').toBe(false);
    expect(referenceProblemsOnLine('Skill("oh-my-claudecode:compact")', skillNames, knownNames)).toEqual([
      'Skill("oh-my-claudecode:compact")',
    ]);
    expect(referenceProblemsOnLine('Skill("oh-my-claudecode:skillify")', skillNames, knownNames)).toEqual([]);
  });
});
