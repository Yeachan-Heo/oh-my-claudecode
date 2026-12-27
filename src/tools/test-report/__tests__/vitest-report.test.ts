import { describe, expect, it } from 'vitest';
import { parseVitestReport } from '../vitest-report.js';
import { ExplorerError, MAX_FILES } from '../contracts.js';

/** A report in the shape of the Vitest 4 JSON reporter, with the keys the reporter adds and the parser strips. */
function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: 3,
    numPassedTests: 1,
    numFailedTests: 1,
    numPendingTests: 1,
    numTodoTests: 0,
    snapshot: { added: 0 },
    startTime: 1000,
    success: false,
    testResults: [
      {
        assertionResults: [
          {
            ancestorTitles: ['group'],
            fullName: 'group passes',
            status: 'passed',
            title: 'passes',
            duration: 2,
            failureMessages: [],
            location: { line: 3, column: 2 },
            meta: {},
            tags: [],
          },
          {
            ancestorTitles: ['group'],
            fullName: 'group fails',
            status: 'failed',
            title: 'fails',
            duration: 4,
            failureMessages: ['expected 1 to be 2', 'second message'],
            location: null,
            meta: {},
            tags: [],
          },
          {
            ancestorTitles: [],
            fullName: 'skipped one',
            status: 'skipped',
            title: 'skipped one',
            failureMessages: [],
            meta: {},
            tags: [],
          },
        ],
        startTime: 1000,
        endTime: 1020,
        status: 'failed',
        message: '',
        name: '/project/a.test.ts',
      },
    ],
    coverageMap: undefined,
    ...overrides,
  };
}

describe('parseVitestReport', () => {
  it('accepts a Vitest 4 report with the keys the reporter adds', () => {
    const parsed = parseVitestReport(report());
    expect(parsed.adapter).toEqual({ name: 'vitest-json', version: 1 });
    expect(parsed.computed.assertions).toBe(3);
    expect(parsed.computed.failures).toBe(1);
    expect(parsed.consistencyWarnings).toEqual([]);
  });

  it('numbers items by file and assertion and keeps the failure messages joined', () => {
    const parsed = parseVitestReport(report());
    const failed = parsed.files[0].items[1];
    expect(failed.itemId).toBe('f0:a1');
    expect(failed.diagnostics).toBe('expected 1 to be 2\n\nsecond message');
    expect(failed.location).toBeNull();
    expect(parsed.files[0].items[0].location).toEqual({ line: 3, column: 2 });
  });

  it('counts skipped assertions with pending ones in the pending total', () => {
    const parsed = parseVitestReport(report());
    expect(parsed.computed.statuses.skipped).toBe(1);
    expect(parsed.consistencyWarnings).toEqual([]);
  });

  it('adds a file-error item when the file failed without an assertion failure', () => {
    const parsed = parseVitestReport(
      report({
        numTotalTests: 0,
        numFailedTests: 0,
        numPassedTests: 0,
        numPendingTests: 0,
        numFailedTestSuites: 1,
        success: false,
        testResults: [
          {
            assertionResults: [],
            startTime: 1000,
            endTime: 1001,
            status: 'failed',
            message: "Cannot find module './missing'",
            name: '/project/broken.test.ts',
          },
        ],
      }),
    );
    expect(parsed.computed.fileErrors).toBe(1);
    expect(parsed.computed.failures).toBe(1);
    expect(parsed.files[0].items[0].itemId).toBe('f0:error');
    expect(parsed.files[0].items[0].diagnostics).toBe("Cannot find module './missing'");
  });

  it('reports counters that disagree with the entries as consistency warnings', () => {
    const parsed = parseVitestReport(report({ numTotalTests: 9 }));
    expect(parsed.consistencyWarnings).toEqual(['numTotalTests reports 9 but entries contain 3.']);
  });

  it('refuses a document that is not a Vitest report with INVALID_REPORT', () => {
    expect(() => parseVitestReport({ testResults: 'nope' })).toThrow(ExplorerError);
    try {
      parseVitestReport({ testResults: 'nope' });
    } catch (error) {
      expect((error as ExplorerError).code).toBe('INVALID_REPORT');
    }
  });

  it('refuses more than 2000 file entries with REPORT_TOO_LARGE', () => {
    const entry = { assertionResults: [], startTime: 1, endTime: 1, status: 'passed', message: '', name: 'x.test.ts' };
    try {
      parseVitestReport(report({ testResults: Array.from({ length: MAX_FILES + 1 }, () => entry) }));
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as ExplorerError).code).toBe('REPORT_TOO_LARGE');
    }
  });
});
