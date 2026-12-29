/**
 * research_ledger: the claim ledger of a research run. Each claim gets evidence entries and a verdict (accepted,
 * rejected or uncertain). The ledger is the file .omc/research/runs/<researchSessionID>/ledger.json. Every change
 * reads and writes it inside one file lock, so parallel calls keep all their entries. Registered with the research
 * group (OMC_ENABLE_TOOLS=research), in buildOptInTools.
 */
import { z } from 'zod';
type ToolResult = {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
};
/** Path of the ledger of a research run. Throws when the run id is not a safe path segment. */
export declare function researchLedgerPath(researchSessionID: string): string;
/** The ids of the claims whose verdict is uncertain. A run without a ledger has none. */
export declare function uncertainClaimIds(researchSessionID: string): Promise<string[]>;
export declare const researchLedgerTool: {
    name: string;
    description: string;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
    };
    schema: {
        op: z.ZodEnum<["claim", "evidence", "evaluate", "status"]>;
        researchSessionID: z.ZodString;
        claimId: z.ZodOptional<z.ZodString>;
        claim: z.ZodOptional<z.ZodString>;
        confidence: z.ZodOptional<z.ZodEnum<["low", "medium", "high"]>>;
        unknowns: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        evidenceNeeded: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        counterexampleQueries: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        sourceConflictPolicy: z.ZodOptional<z.ZodString>;
        dropCondition: z.ZodOptional<z.ZodString>;
        verifierChecks: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        source: z.ZodOptional<z.ZodString>;
        verdict: z.ZodOptional<z.ZodEnum<["support", "contradict", "uncertain"]>>;
        note: z.ZodOptional<z.ZodString>;
    };
    handler: (args: unknown) => Promise<ToolResult>;
};
export {};
