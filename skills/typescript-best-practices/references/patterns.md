# TypeScript patterns

Read these examples before applying [TypeScript best practices](../SKILL.md).
Load and use the type system discipline in [principles](../../principles/SKILL.md#type-system-discipline) through `skill-router`.
The examples use Zod because it is already installed in this repository.
Reuse an existing schema before defining another one.

## Schema-first parsing

One runtime schema owns the shape. Infer its TypeScript type instead of
maintaining a parallel interface and property-by-property guard.

```ts
import { z } from 'zod';

const AgentConfigSchema = z.object({
  retries: z.number().int().nonnegative(),
  mode: z.enum(['serial', 'parallel']),
});
type AgentConfig = z.infer<typeof AgentConfigSchema>;

function parseAgentConfig(input: unknown): AgentConfig {
  return AgentConfigSchema.parse(input);
}
```

Use `safeParse` for expected parse failures. Keep `unknown` and loose
`Record<string, unknown>` values at the boundary. Downstream functions take
`AgentConfig`. Do not add a dependency for one guard.

## Authoritative derived types

When a generated protocol, OpenAPI, GraphQL, or database type owns a shape,
import it and derive the portion you need with `Pick` or `Omit`. For a
function's result, use `Awaited<ReturnType<typeof loadConfig>>`; for its
arguments, use `Parameters<typeof loadConfig>`. Use `typeof` for a value's
shape. A second handwritten interface can drift from the authority.

## Validated brands

A brand must come from validation, not an unchecked `as`. Use the repository's
existing brand convention. This guard verifies the complete UUID format it
promises before a caller can obtain an `AgentId`.

```ts
type AgentId = string & { readonly __brand: 'AgentId' };

function isAgentId(input: unknown): input is AgentId {
  return typeof input === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input);
}

function parseAgentId(input: unknown): AgentId {
  if (!isAgentId(input)) throw new Error('Invalid agent id');
  return input;
}
```

Use the installed schema library's validated brand when it already owns the
value. Brand only when two meanings sharing a primitive could be confused.
A guard that checks only one field of a larger claimed object is not proof.

## Discriminated unions and exhaustive `never`

Optional fields plus booleans allow contradictory states. Give every valid
variant one discriminant. The `never` assignment makes a new variant require
an explicit branch.

```ts
type Result<T> =
  | { kind: 'ready'; value: T }
  | { kind: 'error'; message: string };

function render(result: Result<number>): string {
  switch (result.kind) {
    case 'ready':
      return String(result.value);
    case 'error':
      return result.message;
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}
```

For a void switch, use `void exhaustive` after the `never` assignment.

## Constructive modeling and total types

Use a structure whose values are all legal for the operation.

```ts
type NonEmpty<T> = [T, ...T[]];
type Pairs<T> = [T, T][];

function first<T>(values: NonEmpty<T>): T {
  return values[0];
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
```

`first` needs a non-empty input. `sum` is total for `[]`, so it keeps `number[]`.
Returning `T | undefined` is another honest contract for a possibly empty
collection. Strengthen the input only when it removes `!`, an unchecked cast,
or a "should never happen" throw. A pairs collection makes odd element counts
unconstructable without repeated length checks.

For time ranges, store start plus a validated non-negative duration and derive
the end. A plain `number` can be negative, so it does not establish that
invariant. Parse or brand the duration before constructing the range.

## `satisfies` and narrowing

```ts
type RetryConfig = { mode: 'serial' | 'parallel'; retries: number };
const config = { mode: 'serial', retries: 3 } satisfies RetryConfig;
// config.mode remains 'serial'; config.retries is number, not the literal 3.
```

Prefer discriminant narrowing, then `in`, `typeof` or `instanceof`, then a
verifying type guard. A cast only follows a proven invariant the compiler
cannot express. Non-null assertions do not validate external data.

## Object arguments and hot paths

```ts
function rangeLength({ start, end }: { start: number; end: number }): number {
  return end - start;
}

rangeLength({ start: 10, end: 20 });
```

Named fields prevent swapped positional arguments. Keep positional arguments
in render loops, tokenizers, parsers, and other hot paths when the extra object
allocation matters. Do not impose an options object on a clear local helper
without a concrete benefit.

## Shared shapes

Use `readonly` on shared configuration and data. Make mutation explicit at
the owner. Expected failures that callers must handle belong in a result
union; an exception remains appropriate for a genuinely exceptional failure.
