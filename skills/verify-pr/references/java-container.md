# Java profile

Use this for a PR that builds with Maven. The profile replaces the Node container for the Java code; the rest of the round
(artifacts, checker, publish) is unchanged.

## Image

`maven:3.9.11-eclipse-temurin-21`, pinned by digest. An image reference without `@sha256:<64 hex>` is refused with exit 2.
Tag and digest are checked when the profile is deployed; a refresh changes the pin and nothing else.

## Round

Prepare the round with the waived execution. No PR code runs on the host, so no approval is needed, but a reason is:

```text
omc verify-pr prepare <pr> --repo <owner/repo> --execution waived --reason '<where the PR code runs>' --context-out <file>
```

Prepare writes `boundary.json` equal to the waived `executionApproval`. A round prepared any other way is refused by `java`.

## Seed one arm

```text
omc verify-pr java seed <dir> --context <file> --arm head
omc verify-pr java seed <dir> --context <file> --arm base
```

The head arm seeds the PR head. The base arm seeds the base commit, so a regression carried by a head-built jar cannot
hide from the base run. Each arm has its own directory, `m2repo-sbx-<arm>`, and a `seed.json` marker. A directory
without the marker is absent. A host-seeded `m2repo-head` or `m2repo-prev` is refused with exit 4; remove it first.

The seed container gets the sanitized source copied in with `docker cp`, no bind mount, no environment variables,
no host `settings.xml`, and one settings file that mirrors every repository (`<mirrorOf>*</mirrorOf>`). The copied-out
repository is the seed. Symbolic links, `.mvn/` and the `<repositories>`, `<pluginRepositories>` and build
`<extensions>` of every pom are removed before the copy.

## Battery

```text
omc verify-pr java battery <dir> --context <file> --arm head -- test
omc verify-pr java battery <dir> --context <file> --arm head --row sdk-write -- install
```

The battery runs `mvn -o -Dmaven.repo.local=/m2 ...` with `--network none` and the arm's repository mounted read-only.
A row that writes gets its own read-write copy with `--row`. The log is `logs/battery-<arm>-<n>.log`; the exit code is the
exit code of Maven (124 on timeout). The battery writes no gate record of its own.

## What this does not protect against

- Lifecycle-bound Maven executions run in the seed container, and no strip list removes them. The container is the
  containment, not the strip.
- The mirror-only egress is the host network policy; this code does not enforce it.
- The seed attestation is host-constructed, not measured. `gate` is `null`.
- The strip is a regex over pom text, not an XML parse.
