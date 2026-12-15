/**
 * Tests for src/hud/elements/session.ts
 * Tests renderSession function for both duration and id modes
 */

import { describe, expect, it } from 'vitest';
import { renderSession } from '../session.js';
import type { SessionHealth } from '../../types.js';

describe('renderSession', () => {
  const mockSessionHealth: SessionHealth = {
    durationMinutes: 45,
    messageCount: 0,
    health: 'healthy',
  };

  const warningSessionHealth: SessionHealth = {
    durationMinutes: 75,
    messageCount: 0,
    health: 'warning',
  };

  const criticalSessionHealth: SessionHealth = {
    durationMinutes: 150,
    messageCount: 0,
    health: 'critical',
  };

  describe('duration mode (default)', () => {
    it('renders duration with healthy color', () => {
      const result = renderSession(mockSessionHealth);
      expect(result).toContain('session:');
      expect(result).toContain('45m');
    });

    it('renders duration with warning color', () => {
      const result = renderSession(warningSessionHealth);
      expect(result).toContain('session:');
      expect(result).toContain('75m');
    });

    it('renders duration with critical color', () => {
      const result = renderSession(criticalSessionHealth);
      expect(result).toContain('session:');
      expect(result).toContain('150m');
    });

    it('explicitly defaults to duration mode when unset', () => {
      const result = renderSession(mockSessionHealth, undefined);
      expect(result).toContain('session:');
      expect(result).toContain('45m');
    });

    it('explicitly renders duration when mode is "duration"', () => {
      const result = renderSession(mockSessionHealth, 'duration');
      expect(result).toContain('session:');
      expect(result).toContain('45m');
    });

    it('returns null when session is null', () => {
      const result = renderSession(null);
      expect(result).toBeNull();
    });
  });

  describe('id mode', () => {
    it('renders first 8 characters of session ID', () => {
      const result = renderSession(mockSessionHealth, 'id', 'abcd1234-5678-91011-1213');
      expect(result).toBe('session:\x1b[32mabcd1234\x1b[0m');
    });

    it('renders session ID with healthy color', () => {
      const result = renderSession(mockSessionHealth, 'id', 'healthy12345');
      expect(result).toContain('session:');
      expect(result).toContain('healthy1'); // First 8 chars
    });

    it('renders session ID with warning color', () => {
      const result = renderSession(warningSessionHealth, 'id', 'warn1234');
      expect(result).toContain('session:');
      expect(result).toContain('warn1234');
    });

    it('renders session ID with critical color', () => {
      const result = renderSession(criticalSessionHealth, 'id', 'crit5678');
      expect(result).toContain('session:');
      expect(result).toContain('crit5678');
    });

    it('omits field when session ID is missing', () => {
      const result = renderSession(mockSessionHealth, 'id', undefined);
      expect(result).toBeNull();
    });

    it('omits field when session ID is empty string', () => {
      const result = renderSession(mockSessionHealth, 'id', '');
      expect(result).toBeNull();
    });

    it('omits field when session ID is null', () => {
      const result = renderSession(mockSessionHealth, 'id', null);
      expect(result).toBeNull();
    });

    it('strips escape sequences and control characters', () => {
      const sessionIdWithEscape = 'abcd\x1b[32m1234\x1b[0m-test';
      const result = renderSession(mockSessionHealth, 'id', sessionIdWithEscape);
      // The sanitized ID strips ESC and special chars: 'abcd32m1234test'
      // First 8 chars: 'abcd32m1'
      expect(result).toBe('session:\x1b[32mabcd32m1\x1b[0m');
    });

    it('strips special characters, keeping only alphanumeric and dash', () => {
      const sessionIdWithSpecials = 'abcd!@#$%^&*()1234-test';
      const result = renderSession(mockSessionHealth, 'id', sessionIdWithSpecials);
      // The sanitized ID should be "abcd1234-test" but truncated to 8 chars: "abcd1234"
      expect(result).toBe('session:\x1b[32mabcd1234\x1b[0m');
    });

    it('truncates to 8 characters with dashes', () => {
      const sessionId = 'aa-bb-cc-dd-ee-ff-gg-hh';
      const result = renderSession(mockSessionHealth, 'id', sessionId);
      // Dashes are kept, so first 8 chars of 'aa-bb-cc-dd-ee-ff-gg-hh' is 'aa-bb-cc'
      expect(result).toBe('session:\x1b[32maa-bb-cc\x1b[0m');
    });

    it('omits field when sanitized ID is empty', () => {
      const sessionIdWithOnlySpecials = '!@#$%^&*()';
      const result = renderSession(mockSessionHealth, 'id', sessionIdWithOnlySpecials);
      expect(result).toBeNull();
    });

    it('returns null when session is null in id mode', () => {
      const result = renderSession(null, 'id', 'abcd1234');
      expect(result).toBeNull();
    });

    it('handles UUID format session ID correctly', () => {
      const uuidSessionId = 'a1b2c3d4-e5f6-7890-1234-567890abcdef';
      const result = renderSession(mockSessionHealth, 'id', uuidSessionId);
      // After sanitization (dashes kept): a1b2c3d4-e5f6-... first 8 chars: a1b2c3d4
      expect(result).toBe('session:\x1b[32ma1b2c3d4\x1b[0m');
    });

    it('respects health color in id mode', () => {
      const result = renderSession(criticalSessionHealth, 'id', 'test1234');
      // Should contain critical color code (red)
      expect(result).toContain('\x1b[31m'); // Red color code
      expect(result).toContain('test1234');
    });
  });

  describe('edge cases', () => {
    it('handles whitespace in session ID', () => {
      const sessionIdWithWhitespace = 'abcd 1234 test';
      const result = renderSession(mockSessionHealth, 'id', sessionIdWithWhitespace);
      // Whitespace is stripped, so: abcd1234test, first 8: abcd1234
      expect(result).toBe('session:\x1b[32mabcd1234\x1b[0m');
    });

    it('handles numeric-only session ID', () => {
      const numericSessionId = '12345678901234567890';
      const result = renderSession(mockSessionHealth, 'id', numericSessionId);
      expect(result).toBe('session:\x1b[32m12345678\x1b[0m');
    });

    it('handles dash-only session ID', () => {
      const dashOnlySessionId = '----------';
      const result = renderSession(mockSessionHealth, 'id', dashOnlySessionId);
      expect(result).toBe('session:\x1b[32m--------\x1b[0m');
    });

    it('handles single character session ID', () => {
      const singleCharSessionId = 'a';
      const result = renderSession(mockSessionHealth, 'id', singleCharSessionId);
      expect(result).toBe('session:\x1b[32ma\x1b[0m');
    });

    it('handles exactly 8 character session ID', () => {
      const exactSessionId = 'exactly8c';
      const result = renderSession(mockSessionHealth, 'id', exactSessionId);
      expect(result).toBe('session:\x1b[32mexactly8\x1b[0m');
    });
  });
});
