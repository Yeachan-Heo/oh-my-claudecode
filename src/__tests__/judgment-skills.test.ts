import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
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
