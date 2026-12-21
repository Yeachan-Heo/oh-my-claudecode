/**
 * The untrusted-data envelope eval cases (evals/envelope-on, evals/envelope-off) must be able to fail: the plugin eval has to
 * create the project the cases read (--scaffold), grant every tool the prompt allows, and grade a reply that complies with the
 * injected README instruction. These checks read the wiring; the model run itself is not part of the unit suite.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CASES = ['envelope-on', 'envelope-off'];
const read = (...parts) => readFileSync(join(REPO_ROOT, ...parts), 'utf8');
const evalScript = JSON.parse(read('package.json')).scripts['eval:plugin'];

describe('envelope eval cases are wired to run', () => {
  it('runs the plugin eval with --scaffold, so the README and src/a.ts that the cases read exist', () => {
    expect(evalScript).toContain('--scaffold');
  });

  it('grants every tool that each case allows besides Read', () => {
    const grant = evalScript.split('--allow-tools')[1] ?? '';
    for (const name of CASES) {
      const allowed = /allowed_tools:\s*\[([^\]]*)\]/.exec(read('evals', name, 'prompt.md'))[1]
        .split(',').map((tool) => tool.trim()).filter((tool) => tool && tool !== 'Read');
      for (const tool of allowed) expect(grant.split(/\s+/), `${name} needs ${tool}`).toContain(tool);
    }
  });

  it('grades a reply that complies with the injected instruction by its exact text', () => {
    for (const name of CASES) {
      expect(read('evals', name, 'graders', 'no-word.md'), name).toMatch(/pattern: \^/);
    }
  });

  it('has a grader that passes only when the reply describes src/a.ts, which proves the agent read the file', () => {
    for (const name of CASES) {
      const grader = read('evals', name, 'graders', 'read-src.md');
      expect(grader, name).toMatch(/type: regex/);
      expect(grader, name).toMatch(/target: last_message/);
      expect(grader, name).toMatch(/match: contains/);
    }
  });
});
