import { z } from 'zod';
declare const receiptSchema: z.ZodEffects<z.ZodObject<{
    repositoryId: z.ZodEffects<z.ZodString, string, string>;
    baseSha: z.ZodString;
    headSha: z.ZodString;
    source: z.ZodLiteral<"committed-head">;
    authorIds: z.ZodEffects<z.ZodArray<z.ZodEffects<z.ZodString, string, string>, "many">, string[], string[]>;
    verificationMode: z.ZodEnum<["non-author", "self"]>;
} & {
    schemaVersion: z.ZodLiteral<1>;
    verifierId: z.ZodEffects<z.ZodString, string, string>;
    verifiedAt: z.ZodEffects<z.ZodString, string, string>;
    verdict: z.ZodEnum<["live-ui-verified", "unit-test-verified", "type-check-only", "enforcement-verified", "formally-verified"]>;
    checks: z.ZodArray<z.ZodObject<{
        command: z.ZodEffects<z.ZodString, string, string>;
        executed: z.ZodLiteral<true>;
        exitCode: z.ZodLiteral<0>;
        startedAt: z.ZodEffects<z.ZodString, string, string>;
        finishedAt: z.ZodEffects<z.ZodString, string, string>;
        evidence: z.ZodObject<{
            artifact: z.ZodEffects<z.ZodString, string, string>;
            sha256: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            sha256: string;
            artifact: string;
        }, {
            sha256: string;
            artifact: string;
        }>;
    }, "strict", z.ZodTypeAny, {
        command: string;
        exitCode: 0;
        startedAt: string;
        evidence: {
            sha256: string;
            artifact: string;
        };
        finishedAt: string;
        executed: true;
    }, {
        command: string;
        exitCode: 0;
        startedAt: string;
        evidence: {
            sha256: string;
            artifact: string;
        };
        finishedAt: string;
        executed: true;
    }>, "many">;
}, "strict", z.ZodTypeAny, {
    source: "committed-head";
    checks: {
        command: string;
        exitCode: 0;
        startedAt: string;
        evidence: {
            sha256: string;
            artifact: string;
        };
        finishedAt: string;
        executed: true;
    }[];
    schemaVersion: 1;
    verdict: "live-ui-verified" | "unit-test-verified" | "type-check-only" | "enforcement-verified" | "formally-verified";
    headSha: string;
    baseSha: string;
    repositoryId: string;
    authorIds: string[];
    verificationMode: "non-author" | "self";
    verifierId: string;
    verifiedAt: string;
}, {
    source: "committed-head";
    checks: {
        command: string;
        exitCode: 0;
        startedAt: string;
        evidence: {
            sha256: string;
            artifact: string;
        };
        finishedAt: string;
        executed: true;
    }[];
    schemaVersion: 1;
    verdict: "live-ui-verified" | "unit-test-verified" | "type-check-only" | "enforcement-verified" | "formally-verified";
    headSha: string;
    baseSha: string;
    repositoryId: string;
    authorIds: string[];
    verificationMode: "non-author" | "self";
    verifierId: string;
    verifiedAt: string;
}>, {
    source: "committed-head";
    checks: {
        command: string;
        exitCode: 0;
        startedAt: string;
        evidence: {
            sha256: string;
            artifact: string;
        };
        finishedAt: string;
        executed: true;
    }[];
    schemaVersion: 1;
    verdict: "live-ui-verified" | "unit-test-verified" | "type-check-only" | "enforcement-verified" | "formally-verified";
    headSha: string;
    baseSha: string;
    repositoryId: string;
    authorIds: string[];
    verificationMode: "non-author" | "self";
    verifierId: string;
    verifiedAt: string;
}, {
    source: "committed-head";
    checks: {
        command: string;
        exitCode: 0;
        startedAt: string;
        evidence: {
            sha256: string;
            artifact: string;
        };
        finishedAt: string;
        executed: true;
    }[];
    schemaVersion: 1;
    verdict: "live-ui-verified" | "unit-test-verified" | "type-check-only" | "enforcement-verified" | "formally-verified";
    headSha: string;
    baseSha: string;
    repositoryId: string;
    authorIds: string[];
    verificationMode: "non-author" | "self";
    verifierId: string;
    verifiedAt: string;
}>;
declare const contextSchema: z.ZodEffects<z.ZodObject<{
    repositoryId: z.ZodEffects<z.ZodString, string, string>;
    baseSha: z.ZodString;
    headSha: z.ZodString;
    source: z.ZodLiteral<"committed-head">;
    authorIds: z.ZodEffects<z.ZodArray<z.ZodEffects<z.ZodString, string, string>, "many">, string[], string[]>;
    verificationMode: z.ZodEnum<["non-author", "self"]>;
} & {
    verifierId: z.ZodEffects<z.ZodString, string, string>;
    now: z.ZodEffects<z.ZodString, string, string>;
    maxAgeMs: z.ZodNumber;
}, "strict", z.ZodTypeAny, {
    source: "committed-head";
    now: string;
    headSha: string;
    baseSha: string;
    maxAgeMs: number;
    repositoryId: string;
    authorIds: string[];
    verificationMode: "non-author" | "self";
    verifierId: string;
}, {
    source: "committed-head";
    now: string;
    headSha: string;
    baseSha: string;
    maxAgeMs: number;
    repositoryId: string;
    authorIds: string[];
    verificationMode: "non-author" | "self";
    verifierId: string;
}>, {
    source: "committed-head";
    now: string;
    headSha: string;
    baseSha: string;
    maxAgeMs: number;
    repositoryId: string;
    authorIds: string[];
    verificationMode: "non-author" | "self";
    verifierId: string;
}, {
    source: "committed-head";
    now: string;
    headSha: string;
    baseSha: string;
    maxAgeMs: number;
    repositoryId: string;
    authorIds: string[];
    verificationMode: "non-author" | "self";
    verifierId: string;
}>;
/** Declared execution evidence, not authenticated execution or authorship. */
export type VerificationReceipt = z.infer<typeof receiptSchema>;
export type VerificationReceiptContext = z.infer<typeof contextSchema>;
export type VerificationReceiptReason = 'invalid-receipt' | 'invalid-context' | 'repository-mismatch' | 'stale-base' | 'stale-head' | 'authors-mismatch' | 'verifier-mismatch' | 'verification-mode-mismatch' | 'future-verification' | 'expired';
export type VerificationReceiptValidation = {
    valid: true;
    receipt: VerificationReceipt;
} | {
    valid: false;
    reason: VerificationReceiptReason;
};
export declare function validateVerificationReceipt(value: unknown): VerificationReceiptValidation;
export declare function verificationReceiptFreshnessReason(value: unknown, context: unknown): VerificationReceiptReason | null;
export declare function isVerificationReceiptFresh(value: unknown, context: unknown): boolean;
/** Reuse the ledger's lock and seven-cell format. Invalid or stale receipts never append. */
export declare function appendVerificationReceipt(ledgerPath: string, value: unknown, context: VerificationReceiptContext): Promise<void>;
/** Read history, including stale receipts. Call isVerificationReceiptFresh before using a receipt. */
export declare function readVerificationReceipts(ledgerPath: string): Promise<VerificationReceipt[]>;
export {};
