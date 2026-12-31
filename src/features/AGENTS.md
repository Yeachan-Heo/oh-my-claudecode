<!-- Parent: ../AGENTS.md -->
<!-- Generated: 2026-01-28 | Updated: 2026-01-31 -->

# features

Core feature modules for oh-my-claudecode - boulder state, context injection, background agents, and more.

## Purpose

This directory contains self-contained feature modules that enhance orchestration:
- **boulder-state/** - Plan state persistence and tracking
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
| `context-injector/` | Context enhancement for prompts |
| `background-agent/` | Background task management |
| `rate-limit-wait/` | Rate limit detection and waiting |
| `change-check/` | `omc check`: lint, type and test checks of the change since its base |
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

### Modification Checklist

#### When Adding a New Feature

1. Create feature directory with `index.ts`, `types.ts`, `constants.ts`
2. Update `docs/FEATURES.md` with API documentation
3. Update `docs/AGENTS.md` if architecture changes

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
| context-injector | Prompt enhancement | In-memory |
| background-agent | Concurrency control | In-memory |
| rate-limit-wait | Rate limit handling | `.omc/state/rate-limits.json` |
| change-check | `omc check`: lint, type and test checks of the change since its base | Global OMC state: `check-passes/`, `check/` |

<!-- MANUAL: -->
