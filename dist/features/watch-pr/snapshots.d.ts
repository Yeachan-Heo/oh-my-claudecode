import { z } from 'zod';
import type { WatchCheckRun } from './policy.js';
/** Capture output and status input share one byte ceiling so every capture is consumable. */
export declare const MAX_OBSERVATION_BYTES: number;
export declare const watchIdentitySchema: z.ZodObject<{
    owner: z.ZodString;
    repo: z.ZodString;
    number: z.ZodNumber;
    baseRefName: z.ZodString;
    headRefName: z.ZodString;
    headSha: z.ZodString;
}, "strict", z.ZodTypeAny, {
    number: number;
    owner: string;
    repo: string;
    headSha: string;
    baseRefName: string;
    headRefName: string;
}, {
    number: number;
    owner: string;
    repo: string;
    headSha: string;
    baseRefName: string;
    headRefName: string;
}>;
export type WatchIdentity = z.infer<typeof watchIdentitySchema>;
declare const failureSchema: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
    kind: z.ZodLiteral<"checks-unavailable">;
    retryable: z.ZodLiteral<true>;
    detail: z.ZodString;
}, "strict", z.ZodTypeAny, {
    detail: string;
    kind: "checks-unavailable";
    retryable: true;
}, {
    detail: string;
    kind: "checks-unavailable";
    retryable: true;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"json-parse">;
    retryable: z.ZodLiteral<true>;
    detail: z.ZodString;
}, "strict", z.ZodTypeAny, {
    detail: string;
    kind: "json-parse";
    retryable: true;
}, {
    detail: string;
    kind: "json-parse";
    retryable: true;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"missing-key">;
    retryable: z.ZodLiteral<true>;
    detail: z.ZodString;
}, "strict", z.ZodTypeAny, {
    detail: string;
    kind: "missing-key";
    retryable: true;
}, {
    detail: string;
    kind: "missing-key";
    retryable: true;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"command-exit">;
    retryable: z.ZodLiteral<true>;
    detail: z.ZodString;
    code: z.ZodEffects<z.ZodNumber, number, number>;
}, "strict", z.ZodTypeAny, {
    code: number;
    detail: string;
    kind: "command-exit";
    retryable: true;
}, {
    code: number;
    detail: string;
    kind: "command-exit";
    retryable: true;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"invalid-context">;
    retryable: z.ZodLiteral<false>;
    detail: z.ZodString;
}, "strict", z.ZodTypeAny, {
    detail: string;
    kind: "invalid-context";
    retryable: false;
}, {
    detail: string;
    kind: "invalid-context";
    retryable: false;
}>]>;
export type WatchQueryFailure = z.infer<typeof failureSchema>;
declare const checksSchema: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
    kind: z.ZodLiteral<"available">;
    source: z.ZodEnum<["gh-pr-checks", "graphql-rollup"]>;
    checks: z.ZodReadonly<z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        state: z.ZodEffects<z.ZodEnum<["pass", "fail", "pending", "skipping", "cancel"]>, "fail" | "pending" | "cancel" | "pass" | "skipping", unknown>;
    }, "strict", z.ZodTypeAny, {
        state: "fail" | "pending" | "cancel" | "pass" | "skipping";
        name: string;
    }, {
        name: string;
        state?: unknown;
    }>, "atleastone">>;
    firstSeen: z.ZodOptional<z.ZodObject<{
        identity: z.ZodObject<{
            owner: z.ZodString;
            repo: z.ZodString;
            number: z.ZodNumber;
            baseRefName: z.ZodString;
            headRefName: z.ZodString;
            headSha: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        }, {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        }>;
        observedAt: z.ZodEffects<z.ZodString, string, string>;
    }, "strict", z.ZodTypeAny, {
        observedAt: string;
        identity: {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        };
    }, {
        observedAt: string;
        identity: {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        };
    }>>;
}, "strict", z.ZodTypeAny, {
    kind: "available";
    source: "gh-pr-checks" | "graphql-rollup";
    checks: readonly [{
        state: "fail" | "pending" | "cancel" | "pass" | "skipping";
        name: string;
    }, ...{
        state: "fail" | "pending" | "cancel" | "pass" | "skipping";
        name: string;
    }[]];
    firstSeen?: {
        observedAt: string;
        identity: {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        };
    } | undefined;
}, {
    kind: "available";
    source: "gh-pr-checks" | "graphql-rollup";
    checks: readonly [{
        name: string;
        state?: unknown;
    }, ...{
        name: string;
        state?: unknown;
    }[]];
    firstSeen?: {
        observedAt: string;
        identity: {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        };
    } | undefined;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"configured-none">;
    evidence: z.ZodString;
    firstSeen: z.ZodOptional<z.ZodObject<{
        identity: z.ZodObject<{
            owner: z.ZodString;
            repo: z.ZodString;
            number: z.ZodNumber;
            baseRefName: z.ZodString;
            headRefName: z.ZodString;
            headSha: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        }, {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        }>;
        observedAt: z.ZodEffects<z.ZodString, string, string>;
    }, "strict", z.ZodTypeAny, {
        observedAt: string;
        identity: {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        };
    }, {
        observedAt: string;
        identity: {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        };
    }>>;
}, "strict", z.ZodTypeAny, {
    kind: "configured-none";
    evidence: string;
    firstSeen?: {
        observedAt: string;
        identity: {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        };
    } | undefined;
}, {
    kind: "configured-none";
    evidence: string;
    firstSeen?: {
        observedAt: string;
        identity: {
            number: number;
            owner: string;
            repo: string;
            headSha: string;
            baseRefName: string;
            headRefName: string;
        };
    } | undefined;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"unavailable">;
    failure: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
        kind: z.ZodLiteral<"checks-unavailable">;
        retryable: z.ZodLiteral<true>;
        detail: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        detail: string;
        kind: "checks-unavailable";
        retryable: true;
    }, {
        detail: string;
        kind: "checks-unavailable";
        retryable: true;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"json-parse">;
        retryable: z.ZodLiteral<true>;
        detail: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        detail: string;
        kind: "json-parse";
        retryable: true;
    }, {
        detail: string;
        kind: "json-parse";
        retryable: true;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"missing-key">;
        retryable: z.ZodLiteral<true>;
        detail: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        detail: string;
        kind: "missing-key";
        retryable: true;
    }, {
        detail: string;
        kind: "missing-key";
        retryable: true;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"command-exit">;
        retryable: z.ZodLiteral<true>;
        detail: z.ZodString;
        code: z.ZodEffects<z.ZodNumber, number, number>;
    }, "strict", z.ZodTypeAny, {
        code: number;
        detail: string;
        kind: "command-exit";
        retryable: true;
    }, {
        code: number;
        detail: string;
        kind: "command-exit";
        retryable: true;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"invalid-context">;
        retryable: z.ZodLiteral<false>;
        detail: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        detail: string;
        kind: "invalid-context";
        retryable: false;
    }, {
        detail: string;
        kind: "invalid-context";
        retryable: false;
    }>]>;
}, "strict", z.ZodTypeAny, {
    kind: "unavailable";
    failure: {
        detail: string;
        kind: "checks-unavailable";
        retryable: true;
    } | {
        detail: string;
        kind: "json-parse";
        retryable: true;
    } | {
        detail: string;
        kind: "missing-key";
        retryable: true;
    } | {
        code: number;
        detail: string;
        kind: "command-exit";
        retryable: true;
    } | {
        detail: string;
        kind: "invalid-context";
        retryable: false;
    };
}, {
    kind: "unavailable";
    failure: {
        detail: string;
        kind: "checks-unavailable";
        retryable: true;
    } | {
        detail: string;
        kind: "json-parse";
        retryable: true;
    } | {
        detail: string;
        kind: "missing-key";
        retryable: true;
    } | {
        code: number;
        detail: string;
        kind: "command-exit";
        retryable: true;
    } | {
        detail: string;
        kind: "invalid-context";
        retryable: false;
    };
}>]>;
export type WatchChecks = z.infer<typeof checksSchema>;
declare const snapshotSchema: z.ZodDiscriminatedUnion<"state", [z.ZodObject<{
    state: z.ZodLiteral<"open">;
    identity: z.ZodObject<{
        owner: z.ZodString;
        repo: z.ZodString;
        number: z.ZodNumber;
        baseRefName: z.ZodString;
        headRefName: z.ZodString;
        headSha: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    }, {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    }>;
    mergeable: z.ZodEffects<z.ZodEnum<["mergeable", "conflicting", "unknown"]>, "unknown" | "mergeable" | "conflicting", unknown>;
    mergeStateStatus: z.ZodEffects<z.ZodEnum<["clean", "unstable", "blocked", "unknown", "behind", "dirty", "draft", "has_hooks", "conflicting"]>, "dirty" | "unknown" | "blocked" | "draft" | "clean" | "behind" | "conflicting" | "unstable" | "has_hooks", unknown>;
    reviewDecision: z.ZodEffects<z.ZodEffects<z.ZodEnum<["approved", "changes_requested", "review_required", "none"]>, "none" | "approved" | "changes_requested" | "review_required", unknown>, "none" | "approved" | "changes_requested" | "review_required", unknown>;
    reviewRequired: z.ZodBoolean;
    isDraft: z.ZodBoolean;
    checks: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
        kind: z.ZodLiteral<"available">;
        source: z.ZodEnum<["gh-pr-checks", "graphql-rollup"]>;
        checks: z.ZodReadonly<z.ZodArray<z.ZodObject<{
            name: z.ZodString;
            state: z.ZodEffects<z.ZodEnum<["pass", "fail", "pending", "skipping", "cancel"]>, "fail" | "pending" | "cancel" | "pass" | "skipping", unknown>;
        }, "strict", z.ZodTypeAny, {
            state: "fail" | "pending" | "cancel" | "pass" | "skipping";
            name: string;
        }, {
            name: string;
            state?: unknown;
        }>, "atleastone">>;
        firstSeen: z.ZodOptional<z.ZodObject<{
            identity: z.ZodObject<{
                owner: z.ZodString;
                repo: z.ZodString;
                number: z.ZodNumber;
                baseRefName: z.ZodString;
                headRefName: z.ZodString;
                headSha: z.ZodString;
            }, "strict", z.ZodTypeAny, {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            }, {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            }>;
            observedAt: z.ZodEffects<z.ZodString, string, string>;
        }, "strict", z.ZodTypeAny, {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        }, {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        }>>;
    }, "strict", z.ZodTypeAny, {
        kind: "available";
        source: "gh-pr-checks" | "graphql-rollup";
        checks: readonly [{
            state: "fail" | "pending" | "cancel" | "pass" | "skipping";
            name: string;
        }, ...{
            state: "fail" | "pending" | "cancel" | "pass" | "skipping";
            name: string;
        }[]];
        firstSeen?: {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        } | undefined;
    }, {
        kind: "available";
        source: "gh-pr-checks" | "graphql-rollup";
        checks: readonly [{
            name: string;
            state?: unknown;
        }, ...{
            name: string;
            state?: unknown;
        }[]];
        firstSeen?: {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        } | undefined;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"configured-none">;
        evidence: z.ZodString;
        firstSeen: z.ZodOptional<z.ZodObject<{
            identity: z.ZodObject<{
                owner: z.ZodString;
                repo: z.ZodString;
                number: z.ZodNumber;
                baseRefName: z.ZodString;
                headRefName: z.ZodString;
                headSha: z.ZodString;
            }, "strict", z.ZodTypeAny, {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            }, {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            }>;
            observedAt: z.ZodEffects<z.ZodString, string, string>;
        }, "strict", z.ZodTypeAny, {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        }, {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        }>>;
    }, "strict", z.ZodTypeAny, {
        kind: "configured-none";
        evidence: string;
        firstSeen?: {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        } | undefined;
    }, {
        kind: "configured-none";
        evidence: string;
        firstSeen?: {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        } | undefined;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"unavailable">;
        failure: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
            kind: z.ZodLiteral<"checks-unavailable">;
            retryable: z.ZodLiteral<true>;
            detail: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        }, {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        }>, z.ZodObject<{
            kind: z.ZodLiteral<"json-parse">;
            retryable: z.ZodLiteral<true>;
            detail: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            detail: string;
            kind: "json-parse";
            retryable: true;
        }, {
            detail: string;
            kind: "json-parse";
            retryable: true;
        }>, z.ZodObject<{
            kind: z.ZodLiteral<"missing-key">;
            retryable: z.ZodLiteral<true>;
            detail: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            detail: string;
            kind: "missing-key";
            retryable: true;
        }, {
            detail: string;
            kind: "missing-key";
            retryable: true;
        }>, z.ZodObject<{
            kind: z.ZodLiteral<"command-exit">;
            retryable: z.ZodLiteral<true>;
            detail: z.ZodString;
            code: z.ZodEffects<z.ZodNumber, number, number>;
        }, "strict", z.ZodTypeAny, {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        }, {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        }>, z.ZodObject<{
            kind: z.ZodLiteral<"invalid-context">;
            retryable: z.ZodLiteral<false>;
            detail: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        }, {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        }>]>;
    }, "strict", z.ZodTypeAny, {
        kind: "unavailable";
        failure: {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        } | {
            detail: string;
            kind: "json-parse";
            retryable: true;
        } | {
            detail: string;
            kind: "missing-key";
            retryable: true;
        } | {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        } | {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        };
    }, {
        kind: "unavailable";
        failure: {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        } | {
            detail: string;
            kind: "json-parse";
            retryable: true;
        } | {
            detail: string;
            kind: "missing-key";
            retryable: true;
        } | {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        } | {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        };
    }>]>;
    threads: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
        kind: z.ZodLiteral<"available">;
        threads: z.ZodReadonly<z.ZodArray<z.ZodObject<{
            id: z.ZodString;
            resolved: z.ZodBoolean;
            inScope: z.ZodBoolean;
        }, "strict", z.ZodTypeAny, {
            id: string;
            resolved: boolean;
            inScope: boolean;
        }, {
            id: string;
            resolved: boolean;
            inScope: boolean;
        }>, "many">>;
    }, "strict", z.ZodTypeAny, {
        kind: "available";
        threads: readonly {
            id: string;
            resolved: boolean;
            inScope: boolean;
        }[];
    }, {
        kind: "available";
        threads: readonly {
            id: string;
            resolved: boolean;
            inScope: boolean;
        }[];
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"unavailable">;
        failure: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
            kind: z.ZodLiteral<"checks-unavailable">;
            retryable: z.ZodLiteral<true>;
            detail: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        }, {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        }>, z.ZodObject<{
            kind: z.ZodLiteral<"json-parse">;
            retryable: z.ZodLiteral<true>;
            detail: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            detail: string;
            kind: "json-parse";
            retryable: true;
        }, {
            detail: string;
            kind: "json-parse";
            retryable: true;
        }>, z.ZodObject<{
            kind: z.ZodLiteral<"missing-key">;
            retryable: z.ZodLiteral<true>;
            detail: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            detail: string;
            kind: "missing-key";
            retryable: true;
        }, {
            detail: string;
            kind: "missing-key";
            retryable: true;
        }>, z.ZodObject<{
            kind: z.ZodLiteral<"command-exit">;
            retryable: z.ZodLiteral<true>;
            detail: z.ZodString;
            code: z.ZodEffects<z.ZodNumber, number, number>;
        }, "strict", z.ZodTypeAny, {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        }, {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        }>, z.ZodObject<{
            kind: z.ZodLiteral<"invalid-context">;
            retryable: z.ZodLiteral<false>;
            detail: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        }, {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        }>]>;
    }, "strict", z.ZodTypeAny, {
        kind: "unavailable";
        failure: {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        } | {
            detail: string;
            kind: "json-parse";
            retryable: true;
        } | {
            detail: string;
            kind: "missing-key";
            retryable: true;
        } | {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        } | {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        };
    }, {
        kind: "unavailable";
        failure: {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        } | {
            detail: string;
            kind: "json-parse";
            retryable: true;
        } | {
            detail: string;
            kind: "missing-key";
            retryable: true;
        } | {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        } | {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        };
    }>]>;
}, "strict", z.ZodTypeAny, {
    state: "open";
    checks: {
        kind: "available";
        source: "gh-pr-checks" | "graphql-rollup";
        checks: readonly [{
            state: "fail" | "pending" | "cancel" | "pass" | "skipping";
            name: string;
        }, ...{
            state: "fail" | "pending" | "cancel" | "pass" | "skipping";
            name: string;
        }[]];
        firstSeen?: {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        } | undefined;
    } | {
        kind: "configured-none";
        evidence: string;
        firstSeen?: {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        } | undefined;
    } | {
        kind: "unavailable";
        failure: {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        } | {
            detail: string;
            kind: "json-parse";
            retryable: true;
        } | {
            detail: string;
            kind: "missing-key";
            retryable: true;
        } | {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        } | {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        };
    };
    identity: {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    };
    mergeable: "unknown" | "mergeable" | "conflicting";
    reviewDecision: "none" | "approved" | "changes_requested" | "review_required";
    mergeStateStatus: "dirty" | "unknown" | "blocked" | "draft" | "clean" | "behind" | "conflicting" | "unstable" | "has_hooks";
    threads: {
        kind: "available";
        threads: readonly {
            id: string;
            resolved: boolean;
            inScope: boolean;
        }[];
    } | {
        kind: "unavailable";
        failure: {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        } | {
            detail: string;
            kind: "json-parse";
            retryable: true;
        } | {
            detail: string;
            kind: "missing-key";
            retryable: true;
        } | {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        } | {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        };
    };
    reviewRequired: boolean;
    isDraft: boolean;
}, {
    state: "open";
    checks: {
        kind: "available";
        source: "gh-pr-checks" | "graphql-rollup";
        checks: readonly [{
            name: string;
            state?: unknown;
        }, ...{
            name: string;
            state?: unknown;
        }[]];
        firstSeen?: {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        } | undefined;
    } | {
        kind: "configured-none";
        evidence: string;
        firstSeen?: {
            observedAt: string;
            identity: {
                number: number;
                owner: string;
                repo: string;
                headSha: string;
                baseRefName: string;
                headRefName: string;
            };
        } | undefined;
    } | {
        kind: "unavailable";
        failure: {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        } | {
            detail: string;
            kind: "json-parse";
            retryable: true;
        } | {
            detail: string;
            kind: "missing-key";
            retryable: true;
        } | {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        } | {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        };
    };
    identity: {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    };
    threads: {
        kind: "available";
        threads: readonly {
            id: string;
            resolved: boolean;
            inScope: boolean;
        }[];
    } | {
        kind: "unavailable";
        failure: {
            detail: string;
            kind: "checks-unavailable";
            retryable: true;
        } | {
            detail: string;
            kind: "json-parse";
            retryable: true;
        } | {
            detail: string;
            kind: "missing-key";
            retryable: true;
        } | {
            code: number;
            detail: string;
            kind: "command-exit";
            retryable: true;
        } | {
            detail: string;
            kind: "invalid-context";
            retryable: false;
        };
    };
    reviewRequired: boolean;
    isDraft: boolean;
    mergeable?: unknown;
    reviewDecision?: unknown;
    mergeStateStatus?: unknown;
}>, z.ZodObject<{
    state: z.ZodLiteral<"closed">;
    identity: z.ZodObject<{
        owner: z.ZodString;
        repo: z.ZodString;
        number: z.ZodNumber;
        baseRefName: z.ZodString;
        headRefName: z.ZodString;
        headSha: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    }, {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    }>;
    mergedAt: z.ZodNull;
}, "strict", z.ZodTypeAny, {
    state: "closed";
    identity: {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    };
    mergedAt: null;
}, {
    state: "closed";
    identity: {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    };
    mergedAt: null;
}>, z.ZodObject<{
    state: z.ZodLiteral<"merged">;
    identity: z.ZodObject<{
        owner: z.ZodString;
        repo: z.ZodString;
        number: z.ZodNumber;
        baseRefName: z.ZodString;
        headRefName: z.ZodString;
        headSha: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    }, {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    }>;
    mergedAt: z.ZodEffects<z.ZodString, string, string>;
}, "strict", z.ZodTypeAny, {
    state: "merged";
    identity: {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    };
    mergedAt: string;
}, {
    state: "merged";
    identity: {
        number: number;
        owner: string;
        repo: string;
        headSha: string;
        baseRefName: string;
        headRefName: string;
    };
    mergedAt: string;
}>]>;
export type WatchSnapshot = z.infer<typeof snapshotSchema>;
export type WatchNonEmpty<T> = readonly [T, ...T[]];
export declare function parseWatchSnapshots(value: unknown): WatchNonEmpty<WatchSnapshot>;
export declare function sameWatchIdentity(a: WatchIdentity, b: WatchIdentity): boolean;
export interface WatchObservation {
    readonly schemaVersion: 1;
    readonly sequence: number;
    readonly observedAt: string;
    readonly mode: 'single' | 'stack' | 'queued-stack';
    readonly targets: WatchNonEmpty<WatchIdentity>;
    readonly snapshots: WatchNonEmpty<WatchSnapshot>;
}
export declare function parseWatchObservation(value: unknown): WatchObservation;
/** Empty reads never establish that checks are not configured. */
export declare function resolveWatchChecks(fast: readonly WatchCheckRun[] | null, graphql: readonly WatchCheckRun[] | null): WatchChecks;
export {};
