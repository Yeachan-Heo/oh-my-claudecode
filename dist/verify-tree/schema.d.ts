import { z } from 'zod';
declare const Evidence: z.ZodDiscriminatedUnion<"type", [z.ZodObject<{
    type: z.ZodLiteral<"test">;
    ref: z.ZodEffects<z.ZodString, string, string>;
}, "strict", z.ZodTypeAny, {
    type: "test";
    ref: string;
}, {
    type: "test";
    ref: string;
}>, z.ZodObject<{
    type: z.ZodLiteral<"not_applicable">;
    reason: z.ZodString;
}, "strict", z.ZodTypeAny, {
    reason: string;
    type: "not_applicable";
}, {
    reason: string;
    type: "not_applicable";
}>]>;
declare const Node: z.ZodObject<{
    id: z.ZodString;
    from: z.ZodUnion<[z.ZodString, z.ZodArray<z.ZodString, "many">]>;
    to: z.ZodUnion<[z.ZodString, z.ZodArray<z.ZodString, "many">]>;
    owner: z.ZodString;
    evidence: z.ZodArray<z.ZodDiscriminatedUnion<"type", [z.ZodObject<{
        type: z.ZodLiteral<"test">;
        ref: z.ZodEffects<z.ZodString, string, string>;
    }, "strict", z.ZodTypeAny, {
        type: "test";
        ref: string;
    }, {
        type: "test";
        ref: string;
    }>, z.ZodObject<{
        type: z.ZodLiteral<"not_applicable">;
        reason: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        reason: string;
        type: "not_applicable";
    }, {
        reason: string;
        type: "not_applicable";
    }>]>, "many">;
    note: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    id: string;
    owner: string;
    from: string | string[];
    to: string | string[];
    evidence: ({
        type: "test";
        ref: string;
    } | {
        reason: string;
        type: "not_applicable";
    })[];
    note?: string | undefined;
}, {
    id: string;
    owner: string;
    from: string | string[];
    to: string | string[];
    evidence: ({
        type: "test";
        ref: string;
    } | {
        reason: string;
        type: "not_applicable";
    })[];
    note?: string | undefined;
}>;
declare const Tree: z.ZodObject<{
    version: z.ZodLiteral<1>;
    root: z.ZodString;
    nodes: z.ZodArray<z.ZodObject<{
        id: z.ZodString;
        from: z.ZodUnion<[z.ZodString, z.ZodArray<z.ZodString, "many">]>;
        to: z.ZodUnion<[z.ZodString, z.ZodArray<z.ZodString, "many">]>;
        owner: z.ZodString;
        evidence: z.ZodArray<z.ZodDiscriminatedUnion<"type", [z.ZodObject<{
            type: z.ZodLiteral<"test">;
            ref: z.ZodEffects<z.ZodString, string, string>;
        }, "strict", z.ZodTypeAny, {
            type: "test";
            ref: string;
        }, {
            type: "test";
            ref: string;
        }>, z.ZodObject<{
            type: z.ZodLiteral<"not_applicable">;
            reason: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            reason: string;
            type: "not_applicable";
        }, {
            reason: string;
            type: "not_applicable";
        }>]>, "many">;
        note: z.ZodOptional<z.ZodString>;
    }, "strict", z.ZodTypeAny, {
        id: string;
        owner: string;
        from: string | string[];
        to: string | string[];
        evidence: ({
            type: "test";
            ref: string;
        } | {
            reason: string;
            type: "not_applicable";
        })[];
        note?: string | undefined;
    }, {
        id: string;
        owner: string;
        from: string | string[];
        to: string | string[];
        evidence: ({
            type: "test";
            ref: string;
        } | {
            reason: string;
            type: "not_applicable";
        })[];
        note?: string | undefined;
    }>, "many">;
}, "strict", z.ZodTypeAny, {
    version: 1;
    root: string;
    nodes: {
        id: string;
        owner: string;
        from: string | string[];
        to: string | string[];
        evidence: ({
            type: "test";
            ref: string;
        } | {
            reason: string;
            type: "not_applicable";
        })[];
        note?: string | undefined;
    }[];
}, {
    version: 1;
    root: string;
    nodes: {
        id: string;
        owner: string;
        from: string | string[];
        to: string | string[];
        evidence: ({
            type: "test";
            ref: string;
        } | {
            reason: string;
            type: "not_applicable";
        })[];
        note?: string | undefined;
    }[];
}>;
export type VerifyTreeEvidence = z.infer<typeof Evidence>;
export type VerifyTreeNode = z.infer<typeof Node>;
export type VerifyTree = z.infer<typeof Tree>;
export type VerifyTreeErrorCode = 'invalid_tree' | 'one_owner_per_transition';
export declare class VerifyTreeError extends Error {
    readonly code: VerifyTreeErrorCode;
    constructor(code: VerifyTreeErrorCode, message: string);
}
/** Validates a parsed Verify Tree file. Throws VerifyTreeError with a stable code. */
export declare function parseVerifyTree(input: unknown): VerifyTree;
/** Splits a `<file>::<test name>` reference at its first separator. */
export declare function splitTestRef(ref: string): {
    file: string;
    name: string;
};
export {};
