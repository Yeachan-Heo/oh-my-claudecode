/**
 * Wiki Relations
 *
 * Graph-mode schema: the `## Relations` section of `.omc/wiki/SCHEMA.md`.
 * The table there is the only vocabulary of typed relations for the wiki.
 * Graph mode is on only when OMC_WIKI_GRAPH=1 and that section exists.
 */
import type { WikiPage, WikiRejectedRelation, WikiRelation, WikiRelationInput } from './types.js';
export interface WikiRelationType {
    /** Relation name, uppercase, e.g. CONTRIBUTED_TO */
    rel: string;
    /** Tag the subject page must carry */
    from: string;
    /** Tag the target page must carry */
    to: string;
    notes: string;
}
export interface WikiRelationSchema {
    relations: WikiRelationType[];
}
/**
 * Parse the `## Relations` section of a SCHEMA.md text.
 * Returns null when the section is absent, which means the wiki is not in graph mode.
 */
export declare function parseRelationSchema(text: string): WikiRelationSchema | null;
/** Read the relation schema of a wiki root. Null when there is no SCHEMA.md or no Relations section. */
export declare function readRelationSchema(root: string): WikiRelationSchema | null;
/**
 * relation_types from `.omc/wiki/ontology.json`, if that file exists and has the list.
 * Used only to report vocabulary drift against the SCHEMA.md table.
 */
export declare function readOntologyRelationTypes(root: string): string[] | null;
/**
 * The relation schema when graph mode is on: OMC_WIKI_GRAPH=1 and SCHEMA.md has a Relations section.
 * Null means graph mode is off for this wiki.
 */
export declare function readGraphSchema(root: string): WikiRelationSchema | null;
/**
 * Check proposed relations against the schema and the pages they touch.
 * Each one is accepted or rejected with a reason; a rejection never stops the page write.
 * `page` is the page as it will be written, so its tags and content are the merged ones.
 */
export declare function checkRelations(root: string, schema: WikiRelationSchema, page: WikiPage, inputs: WikiRelationInput[], defaultSource: string | undefined): {
    accepted: WikiRelation[];
    rejected: WikiRejectedRelation[];
};
/** Add accepted relations to the existing ones, skipping exact duplicates (same rel, target and evidence). */
export declare function addRelations(existing: WikiRelation[], accepted: WikiRelation[]): WikiRelation[];
