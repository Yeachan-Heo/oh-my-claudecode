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

The seed container gets the sanitized source copied in with `docker cp`, no bind mount, no environment variables, no
host `settings.xml`, and one settings file, `/tmp/omc/settings.xml`, that mirrors every repository (`<mirrorOf>*</mirrorOf>`,
id `omc-mirror`). The seed runs `mvn install -Dmaven.test.failure.ignore=true`: the test phase runs too, so the Surefire
providers reach the repository, and the test code of the PR runs in the seed container under the same isolation
(`--cap-drop ALL`, `no-new-privileges`, no credentials, no host mounts). Failing tests do not stop the seed. The Maven
output is in `logs/seed-<arm>.log`; a failed build names that file. The copied-out repository is the seed. Symbolic
links it holds are removed before the marker is written. Symbolic links, `.mvn/` and the `<repositories>`,
`<pluginRepositories>` and build `<extensions>` of every pom are removed from the source before the copy; a plugin's
own `<extensions>true</extensions>` is kept.

The source is the files of the arm's commit, checked out with a private index. It is not `git archive`: archive drops
`export-ignore` paths and expands `export-subst` from the PR's own `.gitattributes`.

## Battery

```text
omc verify-pr java battery <dir> --context <file> --arm head -- test
omc verify-pr java battery <dir> --context <file> --arm head --row sdk-write -- install
```

The battery runs `mvn -o -s /tmp/omc/settings.xml -Dmaven.repo.local=/m2 ...` with `--network none`, and the arm's
repository mounted read-only. With a rootful runtime it runs as the host user (`--user <uid>:<gid>`). The runtime is
asked whether it is rootless (`docker info` SecurityOptions contains `rootless`; `podman info` host.security.rootless is
true); there root in the container is the host user, so `--user` is not passed. If the runtime does not answer, `--user`
is kept. The battery writes the same mirror settings as the
seed, with the same id `omc-mirror`: Maven records which repository an artifact came from, and offline builds only
accept the artifacts of a repository the build names. Rootful: the source is copied in with `docker cp -a`, so the host user owns it inside the container and `target/` can be
written. Rootless: the copy is made without `-a`; the files belong to root inside the container, which is the host user.

A row that writes gets its own read-write copy with `--row`. The log is `logs/battery-<arm>-<n>.log`, or
`logs/battery-<arm>-<row>-<n>.log` with `--row`. The exit code is the exit code of Maven (124 on timeout). The battery
writes no gate record of its own.

## What this does not protect against

- Lifecycle-bound Maven executions and the test phase run in the seed container, and no strip list removes them. The
  container is the containment, not the strip.
- The mirror-only egress is the host network policy; this code does not enforce it.
- The seed attestation is host-constructed, not measured. `gate` is `null`.
- The strip is a regex over pom text, not an XML parse. A `<extension>` element inside a plugin's configuration is
  stripped with the build extensions.
- Rootless Docker and rootless Podman are supported by the detection and the argument change above, and are not checked
  by a real run: the tests use a runtime double. The copy-out and the battery's write to `target/` are unverified there.
