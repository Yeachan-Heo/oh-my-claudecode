---
name: typescript-best-practices
description: "TypeScript grounding for type-system discipline: schema-first boundaries, authoritative derived types, constructive total types, exhaustive unions, validated brands, and object arguments with hot-path exceptions."
aliases: []
metadata:
  credits:
    type-discipline: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# TypeScript Best Practices

Apply the type system discipline in [principles](../principles/SKILL.md#type-system-discipline).
Before writing or reviewing TypeScript, read [the concrete patterns](references/patterns.md).

- **Schema-first boundaries.** External JSON, environment values, CLI arguments, and responses enter as `unknown`. Reuse the repository's runtime schema library and existing schemas before hand-writing property guards. This repository already uses Zod. Infer the type from the schema with `z.infer` or the installed library's equivalent. Do not add a schema dependency for one guard.
- **Authoritative derived types.** Derive from generated protocol, OpenAPI, GraphQL, or database types when those own the shape. Prefer `Pick`, `Omit`, `Parameters`, `ReturnType`, `Awaited`, and `typeof` to a parallel interface. Parse once at the boundary, then trust the named type internally.
- **Discriminated unions over flags.** Model valid variants, not optional-field bags. In each exhaustive switch's default arm, assign the narrowed value to `never` so a new variant fails compilation.
- **Constructive modeling.** Use `[T, ...T[]]` for a required non-empty collection and `[T, T][]` for pairs. Validate numeric constraints such as non-negative durations at creation. A plain `number` does not prove them.
- **Simplest total type.** Keep `T[]` when every operation handles empty input. Strengthen only where the loose type forces `!`, an unchecked cast, or a "should never happen" throw. Returning `T | undefined` is another total contract.
- **Validated brands.** Brand overlapping primitives when mixing them is a realistic bug. Create the brand through a verifying guard or schema parse, never an unchecked `as`. A guard must prove its whole claim.
- **Narrow before asserting.** Prefer a discriminant, `in`, `typeof` or `instanceof`, then a verifying guard. A cast or non-null assertion is not boundary validation. Use `satisfies` for configuration literals without forcing a type assertion.
- **Explicit contracts.** Expected failure belongs in a result union when callers must handle it. Shared shapes are `readonly` unless mutation is deliberate.
- **Object arguments.** Prefer named fields when positional arguments can be confused. Keep positional arguments on hot paths such as render loops, tokenizers, and parsers when object allocation matters.

## Reviewing

Ask which illegal state the type permits. Check schema/type drift, unchecked
brands, partial collection operations, and missing variants. Keep clear local
code boring. Add a type abstraction only when it removes an actual invalid
state or a repeated assumption, not to wrap one obvious function.
