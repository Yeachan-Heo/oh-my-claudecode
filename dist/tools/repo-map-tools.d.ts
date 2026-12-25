/**
 * repo_map: a ranked map of the definitions in a directory, cut to a token budget.
 *
 * Algorithm after aider (Apache-2.0): a file that refers to a name defined in another file links to
 * that file; the ranking is PageRank over those links, personalised to the focus files and the
 * recently changed files. The code here is written from that description.
 */
import { z } from "zod";
export declare const repoMapTool: {
    name: string;
    description: string;
    schema: {
        focus: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        budget_tokens: z.ZodOptional<z.ZodNumber>;
        path: z.ZodOptional<z.ZodString>;
    };
    handler: (args: {
        focus?: string[];
        budget_tokens?: number;
        path?: string;
    }) => Promise<{
        content: {
            type: "text";
            text: string;
        }[];
    }>;
};
/** The background refresh: maps the folder with the listing bounded by REFRESH_LIST_MS and maxEntries (REFRESH_MAX_ENTRIES unless a test passes less). */
export declare function refreshRepoMap(directory: string, maxEntries?: number): Promise<{
    content: {
        type: "text";
        text: string;
    }[];
}>;
