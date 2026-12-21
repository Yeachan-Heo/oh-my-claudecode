export type EffectState = 'intent' | 'dispatched' | 'accepted' | 'rejected' | 'no_change' | 'outcome_unknown';
export type EffectDecision = 'accepted' | 'rejected' | 'no_change';
export interface EffectReceipt {
    decision: EffectDecision;
    receipt_id: string | null;
    projection: Record<string, unknown> | null;
    source: 'provider' | 'owner';
}
export interface EffectRecord {
    scope: string;
    key: string;
    binding_sha256: string;
    state: EffectState;
    receipt?: EffectReceipt;
    updated_at: string;
}
export interface BeginResult {
    status: 'created' | 'existing' | 'binding_conflict';
    record: EffectRecord;
}
export interface TransitionResult {
    status: 'updated' | 'unchanged' | 'binding_conflict';
    changed: boolean;
    record: EffectRecord;
}
