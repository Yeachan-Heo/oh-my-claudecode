/**
 * @license
 * Ported from integrations/test-failure-explorer/src/vitest-report.ts of qwen-code (Copyright 2026 Qwen Team,
 * Apache-2.0). The JSON shape is the one of the Vitest JSON reporter (Vitest 3.2 and 4.x): the parser strips the keys
 * the reporter adds (snapshot, coverageMap, meta, tags) and refuses everything it cannot normalize.
 */
import { type NormalizedReport } from './contracts.js';
export declare function parseVitestReport(value: unknown): NormalizedReport;
