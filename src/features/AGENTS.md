<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-01-28 | Updated: 2026-01-31 -->

# features

Core feature modules for oh-my-claudecode - boulder state, context injection, background agents, and more.

## Purpose

This directory contains self-contained feature modules that enhance orchestration:
- **boulder-state/** - Plan state persistence and tracking
- **notepad-wisdom/** - Plan-scoped learnings, decisions, issues
- **state-manager/** - Standardized state file management
- **context-injector/** - Context enhancement injection
- **background-agent/** - Background task concurrency
- **rate-limit-wait/** - API rate limit handling

## Key Files

| File | Description |
|------|-------------|
| `magic-keywords.ts` | Magic keyword detection (search, analyze, ultrathink) |
| `continuation-enforcement.ts` | Continuation system prompt addition |
| `auto-update.ts` | Silent version checking and updates |
| `background-tasks.ts` | Background task execution patterns |
| `delegation-enforcer.ts` | Enforces delegation-first protocol |

## Subdirectories

| Directory | Purpose |
|-----------|---------|
| `boulder-state/` | Plan state and progress persistence |
| `notepad-wisdom/` | Plan-scoped knowledge capture |
| `state-manager/` | Standardized state file locations |
| `context-injector/` | Context enhancement for prompts |
| `background-agent/` | Background task management |
| `rate-limit-wait/` | Rate limit detection and waiting |
| `builtin-skills/` | Built-in skill definitions |

## For AI Agents

### Working In This Directory

#### Boulder State

Persists plan state across sessions:

```typescript
import { readBoulderState, writeBoulderState, hasBoulder } from './boulder-state';

if (hasBoulder()) {
  const state = readBoulderState();
  state.progress.completedTasks++;
  writeBoulderState(state);
}
```

**State location:** `.omc/state/boulder.json`

#### Notepad Wisdom

Capture learnings during execution:

```typescript
import { initPlanNotepad, addLearning, addDecision } from './notepad-wisdom';

initPlanNotepad('my-plan');
addLearning('my-plan', 'The API requires auth headers');
addDecision('my-plan', 'Using JWT for authentication');
```

**Location:** `.omc/notepads/{plan-name}/`

### Modification Checklist

#### When Adding a New Feature

1. Create feature directory with `index.ts`, `types.ts`, `constants.ts`
2. Update `docs/FEATURES.md` with API documentation
3. Update `docs/AGENTS.md` if architecture changes

#### When Modifying State File Paths

1. Update `state-manager/` for path standardization
2. Consider migration logic for existing state files
3. Document new paths in feature's README or AGENTS.md

### Common Patterns

#### Feature Module Structure

```
feature-name/
├── index.ts     # Main exports
├── types.ts     # TypeScript interfaces
├── constants.ts # Configuration constants
└── *.ts         # Implementation files
```

### Testing Requirements

```bash
npm test -- --grep "features"
```

## Dependencies

### Internal
- Features are self-contained but may import from `shared/types.ts`

### External
| Package | Purpose |
|---------|---------|
| `fs`, `path` | File operations for state persistence |

## Feature Summary

| Feature | Purpose | State Location |
|---------|---------|----------------|
| boulder-state | Plan progress tracking | `.omc/state/boulder.json` |
| notepad-wisdom | Knowledge capture | `.omc/notepads/` |
| state-manager | File path standardization | `.omc/state/`, `~/.omc/state/` |
| context-injector | Prompt enhancement | In-memory |
| background-agent | Concurrency control | In-memory |
| rate-limit-wait | Rate limit handling | `.omc/state/rate-limits.json` |

<!-- MANUAL: -->
