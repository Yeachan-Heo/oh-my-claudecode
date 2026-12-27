import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, '..', '..');

const botWebhookUi = readFileSync(join(PROJECT_ROOT, 'skills', 'bot-webhook-ui', 'SKILL.md'), 'utf-8');
const manualSkillContract = readFileSync(join(__dirname, 'manual-skill-contract.test.ts'), 'utf-8');

describe('judgment skills', () => {
  describe('bot-webhook-ui', () => {
    it('is listed in the shared manual skill contract', () => {
      expect(manualSkillContract).toContain("{ name: 'bot-webhook-ui', maxBytes: 4000 }");
    });

    it('states the delivery limits: eight-second timeout, one outbound attempt, no automatic retry', () => {
      for (const phrase of ['eight-second', 'one outbound attempt', 'no automatic retry']) {
        expect(botWebhookUi).toContain(phrase);
      }
    });

    it('restricts the browser to same-origin calls and previews to loopback', () => {
      expect(botWebhookUi).toContain('same-origin');
      expect(botWebhookUi).toContain('loopback');
    });

    it('agrees on what the server does with a wrong origin, an extra field and a timeout', () => {
      expect(botWebhookUi).toContain('A request with a wrong Origin gets a 4xx');
      expect(botWebhookUi).toContain('an extra payload field is dropped');
      expect(botWebhookUi).toContain('reported as unknown delivery');
    });

    it('names no browser skill and marks the click test unverified when no browser control exists', () => {
      expect(botWebhookUi).not.toContain('`browser` skill');
      expect(botWebhookUi).toContain('mark the click test unverified');
    });

    it('states the rule against keys in query strings and rejects any key or token query parameter', () => {
      expect(botWebhookUi).toContain('Never put a key or token in a URL query string.');
      expect(botWebhookUi).not.toMatch(/[?&](key|token|api_key|secret)=/i);
    });
  });
});

describe('eval-integrity skill', () => {
  const evalIntegrity = readFileSync(join(PROJECT_ROOT, 'skills', 'eval-integrity', 'SKILL.md'), 'utf-8');

  it('is listed in the shared manual skill contract', () => {
    expect(manualSkillContract).toContain("{ name: 'eval-integrity', maxBytes: 5000 }");
  });

  it('is manual-only and disallows Write and Edit in its frontmatter', () => {
    expect(evalIntegrity).toMatch(/^disallowed-tools:.*\bWrite\b.*\bEdit\b/m);
    expect(evalIntegrity).toContain('disable-model-invocation: true');
  });

  it('says Bash is not restricted, so the disallowed edit tools are not a read-only sandbox', () => {
    expect(evalIntegrity).toMatch(/^description:.*Bash is not restricted/m);
  });

  it('states the three verdicts as report first lines', () => {
    for (const verdict of ['PASS', 'FAIL', 'INCONCLUSIVE']) {
      expect(evalIntegrity).toContain(`**Verdict: ${verdict}**`);
    }
  });

  it('lists exactly eight classes', () => {
    const heading = '\n## Eight classes\n';
    const start = evalIntegrity.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    const section = evalIntegrity.slice(start + heading.length).split(/^## /m)[0];
    expect(section.match(/^- \*\*/gm)).toHaveLength(8);
  });
});

describe('moonshot skill', () => {
  const skillDir = join(PROJECT_ROOT, 'skills', 'moonshot');
  const modeFiles = [
    'mode-1-speed.md',
    'mode-2-reduction.md',
    'mode-3-properties.md',
    'mode-4-invariants.md',
  ];

  it('is listed in the shared manual skill contract', () => {
    expect(manualSkillContract).toMatch(/\{ name: 'moonshot', maxBytes: \d+ \}/);
  });

  it('ships one reference file per mode and SKILL.md links each of them', () => {
    const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');
    for (const file of modeFiles) {
      expect(existsSync(join(skillDir, 'references', file)), file).toBe(true);
      expect(skill, file).toContain(`references/${file}`);
    }
  });

  it('states the proof vocabulary and the measurement skills it relies on', () => {
    const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');
    for (const term of ['Proved', 'Falsified', 'Unverified', 'benchmark-checklist', 'perf-diagnosis']) {
      expect(skill, term).toContain(term);
    }
  });

  it('asks for the project property-test library, with a seeded generator and a replayable counterexample', () => {
    const text = readFileSync(join(skillDir, 'references', 'mode-3-properties.md'), 'utf-8');
    expect(text).not.toContain('OMC already ships');
    expect(text).toContain('seeded generator');
    expect(text).toContain('seed');
    expect(text).toContain('shrunk counterexample');
  });

  it('names the source of the speed lens in mode 1', () => {
    expect(readFileSync(join(skillDir, 'references', 'mode-1-speed.md'), 'utf-8')).toContain(
      'Source: loopx/skills/loopx-performance-diagnosis/SKILL.md',
    );
  });
});
