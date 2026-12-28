/**
 * Ontology of the claims (OMC_WIKI_CLAIMS=1): the kinds and relation types a claim may use.
 *
 * The built-in dictionary is DEFAULT_CLAIM_KINDS. .omc/wiki/ontology.json adds to it. Its canonical JSON has a
 * sha256 fingerprint; while the file exists, every write that adds or changes a claim record (add, correct, annotate) must name that fingerprint, so a change to the
 * vocabulary is seen by the writer. Relation types come from the Relations table of SCHEMA.md when there is one.
 */
export declare const DEFAULT_CLAIM_KINDS: readonly ["fact", "decision", "preference", "constraint", "hypothesis", "event", "task", "relation"];
export interface OntologyFile {
    /** Name of the built-in dictionary the file extends; only "default" exists */
    extends?: string;
    claim_kinds?: string[];
    relation_types?: string[];
    page_categories?: string[];
}
export interface OntologyState {
    ontology: OntologyFile;
    /** sha256 of the canonical JSON of the file */
    fingerprint: string;
}
/** The ontology file and its fingerprint; null when there is no ontology.json. Throws when the file is not valid. */
export declare function readOntology(root: string): OntologyState | null;
/** The fingerprint of ontology.json, or null when there is no such file. */
export declare function ontologyFingerprint(root: string): string | null;
/** The claim kinds a write may use: the built-in ones and those ontology.json adds. */
export declare function effectiveClaimKinds(root: string): string[];
/** Throws unless the claim kind is in the ontology. */
export declare function requireClaimKind(root: string, claimKind: string): void;
/**
 * Throws unless a write that names `expected` may go on. With no ontology.json nothing is checked.
 * With one, the write must carry its current fingerprint.
 */
export declare function requireOntologyFingerprint(root: string, expected: string | undefined): void;
/**
 * Throws unless the relation type is allowed: a row of the SCHEMA.md Relations table when there is one,
 * otherwise a relation_types entry of ontology.json when that lists them.
 */
export declare function requireRelationType(root: string, relationType: string | undefined): void;
