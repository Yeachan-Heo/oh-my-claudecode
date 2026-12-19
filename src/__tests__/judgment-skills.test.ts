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

    it('never puts a key or token in a URL query string', () => {
      expect(botWebhookUi).not.toMatch(/https:\/\/[^ ]*[?&](key|token)=/);
    });
  });
});
