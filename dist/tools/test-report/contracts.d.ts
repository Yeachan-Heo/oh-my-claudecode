/**
 * Contracts of the test report explorer: limits, the normalized report and the stored snapshot.
 *
 * Ported from integrations/test-failure-explorer/src/contracts.ts of qwen-code (Apache-2.0, Copyright 2026 Qwen Team),
 * with the view-spec fields left out and the limits of the result budget changed to bytes.
 */
import { z } from 'zod';
export declare const MAX_SOURCE_BYTES: number;
export declare const MAX_SNAPSHOT_BYTES: number;
export declare const MAX_FILES = 2000;
export declare const MAX_ASSERTIONS = 20000;
/** The whole text of one tool result, in UTF-8 bytes. */
export declare const MAX_RESULT_BYTES = 8000;
/** The characters of one detail fragment; a fragment is shorter when it would not fit MAX_RESULT_BYTES. */
export declare const MAX_DETAIL_CHARS = 8000;
export declare const REPORT_ID_PATTERN: RegExp;
export declare const ADAPTER: {
    readonly name: "vitest-json";
    readonly version: 1;
};
export declare const PROVENANCE: {
    readonly kind: "report-only";
    readonly processExitCode: "unknown";
    readonly runCompleteness: "unknown";
    readonly unhandledErrors: "unavailable";
    readonly testedCommit: "unknown";
};
export type ExplorerErrorCode = 'INVALID_REPORT' | 'REPORT_TOO_LARGE' | 'PATH_OUTSIDE_WORKSPACE' | 'REPORT_UNAVAILABLE' | 'INVALID_QUERY' | 'STORAGE_ERROR';
export declare class ExplorerError extends Error {
    readonly code: ExplorerErrorCode;
    constructor(code: ExplorerErrorCode, message: string);
}
export declare const testStatusSchema: z.ZodEnum<["passed", "failed", "skipped", "pending", "todo", "disabled"]>;
export type TestStatus = z.infer<typeof testStatusSchema>;
export declare const reportedSchema: z.ZodObject<{
    numTotalTestSuites: z.ZodNumber;
    numPassedTestSuites: z.ZodNumber;
    numFailedTestSuites: z.ZodNumber;
    numPendingTestSuites: z.ZodNumber;
    numTotalTests: z.ZodNumber;
    numPassedTests: z.ZodNumber;
    numFailedTests: z.ZodNumber;
    numPendingTests: z.ZodNumber;
    numTodoTests: z.ZodNumber;
    startTime: z.ZodNumber;
    success: z.ZodBoolean;
}, "strict", z.ZodTypeAny, {
    success: boolean;
    numTotalTestSuites: number;
    numPassedTestSuites: number;
    numFailedTestSuites: number;
    numPendingTestSuites: number;
    numTotalTests: number;
    numPassedTests: number;
    numFailedTests: number;
    numPendingTests: number;
    numTodoTests: number;
    startTime: number;
}, {
    success: boolean;
    numTotalTestSuites: number;
    numPassedTestSuites: number;
    numFailedTestSuites: number;
    numPendingTestSuites: number;
    numTotalTests: number;
    numPassedTests: number;
    numFailedTests: number;
    numPendingTests: number;
    numTodoTests: number;
    startTime: number;
}>;
export declare const reportItemSchema: z.ZodObject<{
    itemId: z.ZodString;
    kind: z.ZodEnum<["assertion", "file-error"]>;
    fileIndex: z.ZodNumber;
    assertionIndex: z.ZodOptional<z.ZodNumber>;
    path: z.ZodString;
    title: z.ZodString;
    fullName: z.ZodString;
    status: z.ZodEnum<["passed", "failed", "skipped", "pending", "todo", "disabled"]>;
    diagnostics: z.ZodString;
    duration: z.ZodNullable<z.ZodNumber>;
    location: z.ZodNullable<z.ZodObject<{
        line: z.ZodNumber;
        column: z.ZodNumber;
    }, "strict", z.ZodTypeAny, {
        line: number;
        column: number;
    }, {
        line: number;
        column: number;
    }>>;
}, "strict", z.ZodTypeAny, {
    path: string;
    status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
    kind: "assertion" | "file-error";
    diagnostics: string;
    location: {
        line: number;
        column: number;
    } | null;
    title: string;
    duration: number | null;
    itemId: string;
    fileIndex: number;
    fullName: string;
    assertionIndex?: number | undefined;
}, {
    path: string;
    status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
    kind: "assertion" | "file-error";
    diagnostics: string;
    location: {
        line: number;
        column: number;
    } | null;
    title: string;
    duration: number | null;
    itemId: string;
    fileIndex: number;
    fullName: string;
    assertionIndex?: number | undefined;
}>;
export type ReportItem = z.infer<typeof reportItemSchema>;
export declare const normalizedReportSchema: z.ZodObject<{
    adapter: z.ZodObject<{
        name: z.ZodLiteral<"vitest-json">;
        version: z.ZodLiteral<1>;
    }, "strict", z.ZodTypeAny, {
        version: 1;
        name: "vitest-json";
    }, {
        version: 1;
        name: "vitest-json";
    }>;
    provenance: z.ZodObject<{
        kind: z.ZodLiteral<"report-only">;
        processExitCode: z.ZodLiteral<"unknown">;
        runCompleteness: z.ZodLiteral<"unknown">;
        unhandledErrors: z.ZodLiteral<"unavailable">;
        testedCommit: z.ZodLiteral<"unknown">;
    }, "strict", z.ZodTypeAny, {
        kind: "report-only";
        processExitCode: "unknown";
        runCompleteness: "unknown";
        unhandledErrors: "unavailable";
        testedCommit: "unknown";
    }, {
        kind: "report-only";
        processExitCode: "unknown";
        runCompleteness: "unknown";
        unhandledErrors: "unavailable";
        testedCommit: "unknown";
    }>;
    reported: z.ZodObject<{
        numTotalTestSuites: z.ZodNumber;
        numPassedTestSuites: z.ZodNumber;
        numFailedTestSuites: z.ZodNumber;
        numPendingTestSuites: z.ZodNumber;
        numTotalTests: z.ZodNumber;
        numPassedTests: z.ZodNumber;
        numFailedTests: z.ZodNumber;
        numPendingTests: z.ZodNumber;
        numTodoTests: z.ZodNumber;
        startTime: z.ZodNumber;
        success: z.ZodBoolean;
    }, "strict", z.ZodTypeAny, {
        success: boolean;
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numFailedTestSuites: number;
        numPendingTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
        numPendingTests: number;
        numTodoTests: number;
        startTime: number;
    }, {
        success: boolean;
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numFailedTestSuites: number;
        numPendingTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
        numPendingTests: number;
        numTodoTests: number;
        startTime: number;
    }>;
    computed: z.ZodObject<{
        fileEntries: z.ZodNumber;
        passedFiles: z.ZodNumber;
        failedFiles: z.ZodNumber;
        assertions: z.ZodNumber;
        statuses: z.ZodObject<{
            passed: z.ZodNumber;
            failed: z.ZodNumber;
            skipped: z.ZodNumber;
            pending: z.ZodNumber;
            todo: z.ZodNumber;
            disabled: z.ZodNumber;
        }, "strict", z.ZodTypeAny, {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        }, {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        }>;
        fileErrors: z.ZodNumber;
        failures: z.ZodNumber;
    }, "strict", z.ZodTypeAny, {
        failures: number;
        fileEntries: number;
        passedFiles: number;
        failedFiles: number;
        assertions: number;
        statuses: {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        };
        fileErrors: number;
    }, {
        failures: number;
        fileEntries: number;
        passedFiles: number;
        failedFiles: number;
        assertions: number;
        statuses: {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        };
        fileErrors: number;
    }>;
    consistencyWarnings: z.ZodArray<z.ZodString, "many">;
    files: z.ZodArray<z.ZodObject<{
        fileIndex: z.ZodNumber;
        path: z.ZodString;
        status: z.ZodEnum<["passed", "failed"]>;
        startTime: z.ZodNumber;
        endTime: z.ZodNumber;
        items: z.ZodArray<z.ZodObject<{
            itemId: z.ZodString;
            kind: z.ZodEnum<["assertion", "file-error"]>;
            fileIndex: z.ZodNumber;
            assertionIndex: z.ZodOptional<z.ZodNumber>;
            path: z.ZodString;
            title: z.ZodString;
            fullName: z.ZodString;
            status: z.ZodEnum<["passed", "failed", "skipped", "pending", "todo", "disabled"]>;
            diagnostics: z.ZodString;
            duration: z.ZodNullable<z.ZodNumber>;
            location: z.ZodNullable<z.ZodObject<{
                line: z.ZodNumber;
                column: z.ZodNumber;
            }, "strict", z.ZodTypeAny, {
                line: number;
                column: number;
            }, {
                line: number;
                column: number;
            }>>;
        }, "strict", z.ZodTypeAny, {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }, {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }>, "many">;
    }, "strict", z.ZodTypeAny, {
        path: string;
        status: "failed" | "passed";
        items: {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }[];
        startTime: number;
        fileIndex: number;
        endTime: number;
    }, {
        path: string;
        status: "failed" | "passed";
        items: {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }[];
        startTime: number;
        fileIndex: number;
        endTime: number;
    }>, "many">;
}, "strict", z.ZodTypeAny, {
    files: {
        path: string;
        status: "failed" | "passed";
        items: {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }[];
        startTime: number;
        fileIndex: number;
        endTime: number;
    }[];
    adapter: {
        version: 1;
        name: "vitest-json";
    };
    provenance: {
        kind: "report-only";
        processExitCode: "unknown";
        runCompleteness: "unknown";
        unhandledErrors: "unavailable";
        testedCommit: "unknown";
    };
    reported: {
        success: boolean;
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numFailedTestSuites: number;
        numPendingTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
        numPendingTests: number;
        numTodoTests: number;
        startTime: number;
    };
    computed: {
        failures: number;
        fileEntries: number;
        passedFiles: number;
        failedFiles: number;
        assertions: number;
        statuses: {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        };
        fileErrors: number;
    };
    consistencyWarnings: string[];
}, {
    files: {
        path: string;
        status: "failed" | "passed";
        items: {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }[];
        startTime: number;
        fileIndex: number;
        endTime: number;
    }[];
    adapter: {
        version: 1;
        name: "vitest-json";
    };
    provenance: {
        kind: "report-only";
        processExitCode: "unknown";
        runCompleteness: "unknown";
        unhandledErrors: "unavailable";
        testedCommit: "unknown";
    };
    reported: {
        success: boolean;
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numFailedTestSuites: number;
        numPendingTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
        numPendingTests: number;
        numTodoTests: number;
        startTime: number;
    };
    computed: {
        failures: number;
        fileEntries: number;
        passedFiles: number;
        failedFiles: number;
        assertions: number;
        statuses: {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        };
        fileErrors: number;
    };
    consistencyWarnings: string[];
}>;
export type NormalizedReport = z.infer<typeof normalizedReportSchema>;
export declare const reportSnapshotSchema: z.ZodObject<{
    adapter: z.ZodObject<{
        name: z.ZodLiteral<"vitest-json">;
        version: z.ZodLiteral<1>;
    }, "strict", z.ZodTypeAny, {
        version: 1;
        name: "vitest-json";
    }, {
        version: 1;
        name: "vitest-json";
    }>;
    provenance: z.ZodObject<{
        kind: z.ZodLiteral<"report-only">;
        processExitCode: z.ZodLiteral<"unknown">;
        runCompleteness: z.ZodLiteral<"unknown">;
        unhandledErrors: z.ZodLiteral<"unavailable">;
        testedCommit: z.ZodLiteral<"unknown">;
    }, "strict", z.ZodTypeAny, {
        kind: "report-only";
        processExitCode: "unknown";
        runCompleteness: "unknown";
        unhandledErrors: "unavailable";
        testedCommit: "unknown";
    }, {
        kind: "report-only";
        processExitCode: "unknown";
        runCompleteness: "unknown";
        unhandledErrors: "unavailable";
        testedCommit: "unknown";
    }>;
    reported: z.ZodObject<{
        numTotalTestSuites: z.ZodNumber;
        numPassedTestSuites: z.ZodNumber;
        numFailedTestSuites: z.ZodNumber;
        numPendingTestSuites: z.ZodNumber;
        numTotalTests: z.ZodNumber;
        numPassedTests: z.ZodNumber;
        numFailedTests: z.ZodNumber;
        numPendingTests: z.ZodNumber;
        numTodoTests: z.ZodNumber;
        startTime: z.ZodNumber;
        success: z.ZodBoolean;
    }, "strict", z.ZodTypeAny, {
        success: boolean;
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numFailedTestSuites: number;
        numPendingTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
        numPendingTests: number;
        numTodoTests: number;
        startTime: number;
    }, {
        success: boolean;
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numFailedTestSuites: number;
        numPendingTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
        numPendingTests: number;
        numTodoTests: number;
        startTime: number;
    }>;
    computed: z.ZodObject<{
        fileEntries: z.ZodNumber;
        passedFiles: z.ZodNumber;
        failedFiles: z.ZodNumber;
        assertions: z.ZodNumber;
        statuses: z.ZodObject<{
            passed: z.ZodNumber;
            failed: z.ZodNumber;
            skipped: z.ZodNumber;
            pending: z.ZodNumber;
            todo: z.ZodNumber;
            disabled: z.ZodNumber;
        }, "strict", z.ZodTypeAny, {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        }, {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        }>;
        fileErrors: z.ZodNumber;
        failures: z.ZodNumber;
    }, "strict", z.ZodTypeAny, {
        failures: number;
        fileEntries: number;
        passedFiles: number;
        failedFiles: number;
        assertions: number;
        statuses: {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        };
        fileErrors: number;
    }, {
        failures: number;
        fileEntries: number;
        passedFiles: number;
        failedFiles: number;
        assertions: number;
        statuses: {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        };
        fileErrors: number;
    }>;
    consistencyWarnings: z.ZodArray<z.ZodString, "many">;
    files: z.ZodArray<z.ZodObject<{
        fileIndex: z.ZodNumber;
        path: z.ZodString;
        status: z.ZodEnum<["passed", "failed"]>;
        startTime: z.ZodNumber;
        endTime: z.ZodNumber;
        items: z.ZodArray<z.ZodObject<{
            itemId: z.ZodString;
            kind: z.ZodEnum<["assertion", "file-error"]>;
            fileIndex: z.ZodNumber;
            assertionIndex: z.ZodOptional<z.ZodNumber>;
            path: z.ZodString;
            title: z.ZodString;
            fullName: z.ZodString;
            status: z.ZodEnum<["passed", "failed", "skipped", "pending", "todo", "disabled"]>;
            diagnostics: z.ZodString;
            duration: z.ZodNullable<z.ZodNumber>;
            location: z.ZodNullable<z.ZodObject<{
                line: z.ZodNumber;
                column: z.ZodNumber;
            }, "strict", z.ZodTypeAny, {
                line: number;
                column: number;
            }, {
                line: number;
                column: number;
            }>>;
        }, "strict", z.ZodTypeAny, {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }, {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }>, "many">;
    }, "strict", z.ZodTypeAny, {
        path: string;
        status: "failed" | "passed";
        items: {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }[];
        startTime: number;
        fileIndex: number;
        endTime: number;
    }, {
        path: string;
        status: "failed" | "passed";
        items: {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }[];
        startTime: number;
        fileIndex: number;
        endTime: number;
    }>, "many">;
} & {
    schemaVersion: z.ZodLiteral<1>;
    reportId: z.ZodString;
    source: z.ZodObject<{
        relativePath: z.ZodString;
        sha256: z.ZodString;
        bytes: z.ZodNumber;
    }, "strict", z.ZodTypeAny, {
        sha256: string;
        bytes: number;
        relativePath: string;
    }, {
        sha256: string;
        bytes: number;
        relativePath: string;
    }>;
    importedAt: z.ZodString;
    snapshotChecksum: z.ZodString;
}, "strict", z.ZodTypeAny, {
    source: {
        sha256: string;
        bytes: number;
        relativePath: string;
    };
    files: {
        path: string;
        status: "failed" | "passed";
        items: {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }[];
        startTime: number;
        fileIndex: number;
        endTime: number;
    }[];
    schemaVersion: 1;
    adapter: {
        version: 1;
        name: "vitest-json";
    };
    provenance: {
        kind: "report-only";
        processExitCode: "unknown";
        runCompleteness: "unknown";
        unhandledErrors: "unavailable";
        testedCommit: "unknown";
    };
    reported: {
        success: boolean;
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numFailedTestSuites: number;
        numPendingTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
        numPendingTests: number;
        numTodoTests: number;
        startTime: number;
    };
    computed: {
        failures: number;
        fileEntries: number;
        passedFiles: number;
        failedFiles: number;
        assertions: number;
        statuses: {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        };
        fileErrors: number;
    };
    consistencyWarnings: string[];
    reportId: string;
    importedAt: string;
    snapshotChecksum: string;
}, {
    source: {
        sha256: string;
        bytes: number;
        relativePath: string;
    };
    files: {
        path: string;
        status: "failed" | "passed";
        items: {
            path: string;
            status: "pending" | "disabled" | "failed" | "skipped" | "passed" | "todo";
            kind: "assertion" | "file-error";
            diagnostics: string;
            location: {
                line: number;
                column: number;
            } | null;
            title: string;
            duration: number | null;
            itemId: string;
            fileIndex: number;
            fullName: string;
            assertionIndex?: number | undefined;
        }[];
        startTime: number;
        fileIndex: number;
        endTime: number;
    }[];
    schemaVersion: 1;
    adapter: {
        version: 1;
        name: "vitest-json";
    };
    provenance: {
        kind: "report-only";
        processExitCode: "unknown";
        runCompleteness: "unknown";
        unhandledErrors: "unavailable";
        testedCommit: "unknown";
    };
    reported: {
        success: boolean;
        numTotalTestSuites: number;
        numPassedTestSuites: number;
        numFailedTestSuites: number;
        numPendingTestSuites: number;
        numTotalTests: number;
        numPassedTests: number;
        numFailedTests: number;
        numPendingTests: number;
        numTodoTests: number;
        startTime: number;
    };
    computed: {
        failures: number;
        fileEntries: number;
        passedFiles: number;
        failedFiles: number;
        assertions: number;
        statuses: {
            pending: number;
            disabled: number;
            failed: number;
            skipped: number;
            passed: number;
            todo: number;
        };
        fileErrors: number;
    };
    consistencyWarnings: string[];
    reportId: string;
    importedAt: string;
    snapshotChecksum: string;
}>;
export type ReportSnapshot = z.infer<typeof reportSnapshotSchema>;
