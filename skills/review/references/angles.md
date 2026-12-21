<!-- Adapted from qwen-code's review agent briefs (Apache-2.0): packages/cli/src/commands/review/lib/agent-briefs.ts, angles 1d and 1e. -->

# Angles 1d and 1e

Two extra checks for a substantial change. Each runs as its own pass and is reported apart from the standards and intent axes.

## 1d: language pitfalls

Name the language and framework of the diff first. Then walk every added hunk against the classic footguns of that language. A checklist that matches nothing is a complete pass, not a miss: report the list you carried and the language.

- JavaScript and TypeScript: `==` where `===` is meant; falsy checks that drop `0`, `''` or `false`; un-awaited promises; `parseInt` without a radix.
- Python: mutable default arguments; late-binding closures in loops; a bare `except:` that swallows `KeyboardInterrupt`.
- Go: writes to a nil map; an error assigned to `_`; `defer` inside a loop.
- Java and Kotlin: `==` where `.equals` is meant (Kotlin `==` is already structural); mutating a collection during iteration; a closeable that is never closed.
- Any language: SQL built by concatenating caller values; date arithmetic across a DST change; float equality; a regex built from unescaped input.

For each hit, name the footgun and the input or state that triggers it. Instances in unchanged code are out of scope unless the change makes them reachable.

## 1e: wrapper and proxy routing

Run 1e when `wrapperSignal` is not explicitly `false` in the plan. A diff with no wrapping type reports that it checked for one and stops.

1. Find every wrapping type the diff adds or modifies (cache, proxy, decorator, adapter, facade, delegate). Name the wrapped instance each one forwards to.
2. For each method the wrapper exposes, check that the operation resolves on the wrapped instance. A lookup through a registry, session or factory that returns the wrapper itself re-enters the wrapper: infinite recursion, or stale state read from itself.
3. Search the call sites of the wrapper. Every method the callers use must exist on the wrapper and be forwarded. A wrapper typed as an interface it does not fully implement is the same defect.
4. Check each forward: it passes all arguments, keeps error propagation and async behaviour, and returns what the wrapped instance returns.

Report only wrapping types the diff adds or modifies, unless a change in the diff makes a misrouting reachable.
