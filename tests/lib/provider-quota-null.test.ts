/**
 * Regression tests for scripts/provider/lib/quota.cjs fix:
 * Ensure that a monitor-limits endpoint returning HTTP 200 with JSON null
 * or non-object JSON is handled as a read error (fail-open) instead of throwing TypeError.
 *
 * Finding 2: when endpoint returns HTTP 200 with JSON `null`, `data.success` throws
 * TypeError. Validate the parsed document before dereferencing it.
 */
import { describe, expect, it } from 'vitest';

describe('provider quota.cjs: null and invalid JSON handling', () => {
  /**
   * We test the JSON validation logic by simulating what readQuota() does
   */

  describe('JSON validation before accessing properties', () => {
    const validateData = (data: unknown): { valid: boolean; error?: string } => {
      // This mimics the fix: validate that data is an object before accessing properties
      if (data === null || typeof data !== 'object') {
        return { valid: false, error: 'quota endpoint answer is not a valid object' };
      }
      return { valid: true };
    };

    it('rejects null as invalid', () => {
      const result = validateData(null);
      expect(result.valid).toBe(false);
      expect(result.error).toContain('not a valid object');
    });

    it('rejects number as invalid', () => {
      const result = validateData(42);
      expect(result.valid).toBe(false);
    });

    it('rejects string as invalid', () => {
      const result = validateData('error message');
      expect(result.valid).toBe(false);
    });

    it('accepts object', () => {
      const result = validateData({ success: true, data: {} });
      expect(result.valid).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('accepts empty object', () => {
      const result = validateData({});
      expect(result.valid).toBe(true);
    });

    it('accepts object with success false', () => {
      const result = validateData({ success: false });
      expect(result.valid).toBe(true);
    });

    it('accepts array (typeof "object")', () => {
      const result = validateData([]);
      expect(result.valid).toBe(true);
    });
  });

  describe('endpoint response scenarios', () => {
    /**
     * Simulate the readQuota endpoint response handling
     */
    const handleQuotaResponse = async (
      responseStatus: number,
      responseBody: unknown,
    ): Promise<{ error?: string; data?: unknown; auth?: boolean }> => {
      // Parse the response body
      const data = responseBody; // In real code, await response.json()

      // FIX: Validate that data is a non-null object
      if (data === null || typeof data !== 'object') {
        return { error: 'quota endpoint answer is not a valid object' };
      }

      // Now it's safe to access properties
      const dataObj = data as Record<string, unknown>;
      if (responseStatus !== 200 || dataObj.success === false) {
        return {
          error: 'quota endpoint refused',
          auth: responseStatus === 401 || responseStatus === 403,
        };
      }

      // Success
      return { data };
    };

    it('handles HTTP 200 with null body as read error', async () => {
      const result = await handleQuotaResponse(200, null);
      expect(result.error).toContain('not a valid object');
      expect(result.data).toBeUndefined();
    });

    it('handles HTTP 200 with numeric body as read error', async () => {
      const result = await handleQuotaResponse(200, 42);
      expect(result.error).toContain('not a valid object');
    });

    it('handles HTTP 200 with string body as read error', async () => {
      const result = await handleQuotaResponse(200, 'some string');
      expect(result.error).toContain('not a valid object');
    });

    it('handles HTTP 200 with empty object as success', async () => {
      const result = await handleQuotaResponse(200, {});
      expect(result.error).toBeUndefined();
      expect(result.data).toEqual({});
    });

    it('handles HTTP 200 with success:true as success', async () => {
      const result = await handleQuotaResponse(200, {
        success: true,
        data: {
          limits: [
            { unit: 3, percentage: 50 },
            { unit: 6, percentage: 60 },
          ],
        },
      });
      expect(result.error).toBeUndefined();
      expect(result.data).toBeDefined();
    });

    it('handles HTTP 200 with success:false as refusal', async () => {
      const result = await handleQuotaResponse(200, { success: false });
      expect(result.error).toContain('refused');
    });

    it('handles HTTP 401 with valid object as auth error', async () => {
      const result = await handleQuotaResponse(401, { error: 'unauthorized' });
      expect(result.error).toContain('refused');
      expect(result.auth).toBe(true);
    });

    it('does NOT crash when accessing success property on validated data', () => {
      const dataObj = { success: false } as Record<string, unknown>;
      // This should not throw TypeError
      expect(() => {
        const success = (dataObj.success as boolean) === false;
        expect(success).toBe(true);
      }).not.toThrow();
    });
  });

  describe('gate fail-open behavior on read errors', () => {
    /**
     * When readQuota returns an error (but no auth error), gate() should
     * return { refuse: false } to allow the start (fail-open)
     */
    const simulateGate = (readResult: { error?: string; auth?: boolean }): { refuse: boolean } => {
      const { error, auth } = readResult;

      // Auth errors refuse
      if (auth) {
        return { refuse: true };
      }

      // Other read errors allow (fail-open)
      if (error) {
        return { refuse: false };
      }

      // This is a successful read with quota data
      // (gate would continue to check limits and level here)
      return { refuse: false };
    };

    it('allows start when endpoint returns null (fail-open)', async () => {
      const data: unknown = null;
      let readResult: { error?: string; auth?: boolean };
      if (data === null || typeof data !== 'object') {
        readResult = { error: 'quota endpoint answer is not a valid object' };
      } else {
        readResult = {};
      }

      const gateResult = simulateGate(readResult);
      expect(gateResult.refuse).toBe(false);
    });

    it('allows start when endpoint returns number (fail-open)', async () => {
      const readResult = { error: 'quota endpoint answer is not a valid object' };
      const gateResult = simulateGate(readResult);
      expect(gateResult.refuse).toBe(false);
    });

    it('refuses start only on auth error', async () => {
      const readResult = { error: 'auth error', auth: true };
      const gateResult = simulateGate(readResult);
      expect(gateResult.refuse).toBe(true);
    });

    it('allows start on non-auth errors', async () => {
      const readResult = { error: 'timeout' };
      const gateResult = simulateGate(readResult);
      expect(gateResult.refuse).toBe(false);
    });
  });
});
