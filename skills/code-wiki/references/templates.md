# Code Wiki Page Templates

Read this file when writing the pages. Replace every `<...>` with content taken from the source, and drop a section only when it truly does not apply to the repo. Each claim needs a `path:line` or a link to the file it describes.

Ported in approach from hermes-agent optional-skills/software-development/code-wiki (MIT).

## README.md

````markdown
# <Project Name>

<One paragraph: what it is and what it is for. Self-contained; do not assume the reader has the source README.>

## Key Concepts

- **<Concept>** - <one line>

## Entry Points

- [`<path/to/main>`](<link>) - <what runs when you start it>

## High-Level Architecture

<Two or three sentences. Detail goes in architecture.md.>

See [architecture.md](architecture.md).

## Module Map

| Module | Purpose |
|---|---|
| [`<module>`](modules/<module>.md) | <one-line purpose> |

## Getting Started

See [getting-started.md](getting-started.md).
````

In a local wiki use relative links. For a cloned repo use `https://github.com/<owner>/<repo>/blob/<sha>/<path>` so the links keep pointing at the reviewed commit.

## architecture.md

````markdown
# Architecture

<Two or three paragraphs: the shape of the system, what talks to what, where data enters and leaves, where state lives.>

## Components

- **<Component>** - <one or two sentences>. See [`modules/<module>.md`](modules/<module>.md).

## System Diagram

```mermaid
flowchart TD
    User([User]) --> Entry[Entry Point]
    Entry --> Core[Core Engine]
    Core --> Store[(Database)]
    Core --> Ext{{External API}}
```

## Data Flow

1. **<Step>** - [`<file>`](<link>)

## Key Design Decisions

- <Anything load-bearing that a reader must know before changing the code>
````

## modules/<name>.md

Key Files paths in backticks are repository-root-relative, for example `src/auth/login.ts`, not relative to the module.

````markdown
# Module: `<module>`

<One or two sentences on what the module does, in domain terms.>

## Responsibilities

- <bullet>

## Key Files

- [`<repo/relative/path/to/file>`](<link>) - <what it does>

## Public API

<Functions, classes and constants that other code uses. Show signatures, not bodies. Cite `path:line` for each.>

## Internal Structure

<How the module is organized and where its state lives.>

## Dependencies

- **Used by:** <modules>
- **Uses:** <modules and external libraries>

## Notable Patterns and Gotchas

- <Anything non-obvious>
````

## diagrams/class-diagram.md

````markdown
# Class Diagram

## Core Types

```mermaid
classDiagram
    class Agent {
        +string name
        +list~Tool~ tools
        +chat(message) string
    }
    class Tool {
        <<interface>>
        +name string
        +execute(args) any
    }
    Agent --> Tool : uses
    Tool <|-- TerminalTool
```

## Notes

<What the diagram cannot express: lifecycle, threading, ownership.>
````

Pick the 5 to 10 most important types and read each one before drawing it.

## diagrams/sequences.md

````markdown
# Sequence Diagrams

## Workflow: <Name>

<One sentence: what the workflow does and when it runs.>

```mermaid
sequenceDiagram
    participant User
    participant CLI
    participant Agent
    User->>CLI: submits a request
    CLI->>Agent: handle(request)
    Agent-->>CLI: result
    CLI-->>User: output
```

### Walkthrough

1. **<Step>** - [`<path>:<symbol>`](<link>)
````

Trace each call path from the entry point through the code. Every participant must be a real component the reader can find.

## getting-started.md

````markdown
# Getting Started

## Prerequisites

<From the manifests and README. Give versions when they are pinned.>

## Installation

```bash
<exact commands>
```

## First Run

```bash
<the smallest command that shows the system doing something useful>
```

## Configuration

- `<config file>` - <what it controls>
- Environment variable `<NAME>` - <what it controls>

## Where to Go Next

- Architecture: [architecture.md](architecture.md)
- Module reference: [README.md](README.md#module-map)
````

## api.md (libraries and API servers only)

Write it only when the repo exposes a public API. List the public entry points from the package exports, route handlers or OpenAPI spec. For each: signature, parameters, return type and a one-line description, grouped by category. Skip the page for applications that expose no API.
