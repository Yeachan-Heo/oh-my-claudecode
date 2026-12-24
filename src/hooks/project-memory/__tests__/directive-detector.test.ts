/**
 * Tests for the directive detector: a stored directive keeps the whole matched clause
 */

import { describe, it, expect } from 'vitest';
import { detectDirectivesFromMessage } from '../directive-detector.js';

describe('detectDirectivesFromMessage', () => {
  it('keeps the verb and the negation of a "never" directive', () => {
    const directives = detectDirectivesFromMessage('Never modify migrations/001.sql');

    expect(directives.map(d => d.directive)).toEqual(['Never modify migrations/001.sql']);
  });

  it('keeps the negation of a "don\'t" directive', () => {
    const directives = detectDirectivesFromMessage("Don't touch production.env");

    expect(directives.map(d => d.directive)).toEqual(["Don't touch production.env"]);
  });

  it('stores one entry when two scope patterns match the same clause', () => {
    const directives = detectDirectivesFromMessage('Out of scope: billing service');

    expect(directives.map(d => d.directive)).toEqual(['Out of scope: billing service']);
  });

  it('keeps the length check on the captured text, not on the whole clause', () => {
    expect(detectDirectivesFromMessage('Focus on tests')).toEqual([]);

    const directives = detectDirectivesFromMessage('Focus on the parser');

    expect(directives.map(d => d.directive)).toEqual(['Focus on the parser']);
  });

  it('keeps the condition and the action of a conditional directive', () => {
    const directives = detectDirectivesFromMessage('When editing hooks, never use console.log');

    expect(directives.map(d => d.directive)).toEqual(['When editing hooks, never use console.log']);
  });
});
