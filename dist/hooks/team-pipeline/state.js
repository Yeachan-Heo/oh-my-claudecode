import { readModeState } from '../../lib/mode-state-io.js';
import { readCanonicalTeamStateCandidate } from '../team-canonical-state.js';
import { TEAM_PIPELINE_SCHEMA_VERSION } from './types.js';
function isTerminalTeamPipelineState(state) {
    return state.phase === 'complete' || state.phase === 'failed' || state.phase === 'cancelled';
}
function synthesizeCanonicalTeamPipelineState(directory, candidate) {
    const now = candidate.updatedAt || candidate.startedAt || new Date().toISOString();
    return {
        schema_version: TEAM_PIPELINE_SCHEMA_VERSION,
        mode: 'team',
        active: candidate.active,
        session_id: candidate.sessionId,
        project_path: candidate.leaderCwd ?? directory,
        phase: candidate.stage,
        phase_history: [{
                phase: candidate.stage,
                entered_at: candidate.startedAt || now,
            }],
        iteration: 1,
        max_iterations: 25,
        artifacts: {
            plan_path: null,
            prd_path: null,
            verify_report_path: null,
        },
        execution: {
            workers_total: 0,
            workers_active: 0,
            tasks_total: 0,
            tasks_completed: 0,
            tasks_failed: 0,
        },
        fix_loop: {
            attempt: 0,
            max_attempts: 3,
            last_failure_reason: null,
        },
        cancel: {
            requested: false,
            requested_at: null,
            preserve_for_resume: false,
        },
        started_at: candidate.startedAt || now,
        updated_at: candidate.updatedAt || now,
        completed_at: candidate.active ? null : (candidate.updatedAt || now),
    };
}
export function readTeamPipelineState(directory, sessionId) {
    if (!sessionId) {
        return null;
    }
    let coarseState = readModeState('team', directory, sessionId);
    if (coarseState && typeof coarseState === 'object' && !Array.isArray(coarseState)) {
        if (coarseState.active === true && !isTerminalTeamPipelineState(coarseState)) {
            return coarseState;
        }
    }
    else {
        coarseState = null;
    }
    const canonical = readCanonicalTeamStateCandidate(directory, sessionId);
    if (canonical) {
        return synthesizeCanonicalTeamPipelineState(directory, canonical);
    }
    return coarseState;
}
