# FE Deployer Production Hardening Design

**Status:** Approved by the user on 2026-09-04 through the instruction to implement the previously reviewed G00-G33 backlog.

## Context

FE Deployer is an Electron, React, and TypeScript desktop application that builds a local frontend project and deploys its artifact to a Linux host over SSH. The audit found release-blocking failures in the packaged Windows application, Git exit handling, rollback scripts, merge semantics, cancellation, and recovery. It also found gaps in configuration evolution, security boundaries, release identity, UI state handling, observability, and automated release gates.

This design turns the audit into seven independently verifiable milestones. Every milestone must leave the application in a working state and must be implemented with regression tests before production changes.

## Binding Decisions

- The desktop client supports Windows only.
- Remote hosts are Linux systems with a POSIX shell and standard filesystem rename semantics.
- Node.js `20.19.4` is only the starting compatibility baseline; the maintained build and CI target is Node.js 24 LTS.
- Electron renderer sandboxing, `contextIsolation`, and disabled `nodeIntegration` remain enabled.
- Merge deployment is transactional: copy the live target to a same-filesystem stage, overlay the new artifact, validate the stage, replace the live target by rename, and retain a real rollback backup until health verification succeeds.
- Configuration schema version 1 is migrated automatically to version 2 with a backup of the source file. Versions newer than 2 are rejected without rewriting them.
- A deployment whose remote outcome cannot be proved after an SSH interruption is `uncertain`; it must never be reported as successful or rolled back without evidence.
- Windows production packaging uses Squirrel. Linux and ZIP makers are not shipped by the Windows-only project.
- No signing or publishing is performed as part of implementation verification. Those actions require explicit user approval and external credentials or cost.

## Architecture

### 1. Startup and release gates

Renderer entry loading is selected by scheme. Development `http:` and `https:` entries use `BrowserWindow.loadURL`. Packaged file entries are converted to a native Windows path and use `BrowserWindow.loadFile`, avoiding malformed `file://D:\\...` URLs. Startup failures log the cause and terminate with exit code 1.

A packaged-application smoke runner launches the produced EXE with `--smoke-test` and an isolated user-data directory. The application emits `FE_DEPLOYER_SMOKE_OK` and exits 0 only after the renderer load promise resolves. Early exit, timeout, a missing marker, or any startup exception is failure; timeout cleanup terminates only the spawned process tree and removes only its unique temporary directory. CI runs static checks and tests on Node.js 24, packages on Windows, and executes the packaged smoke gate.

### 2. Commands, Git, and source identity

`CommandRunner` owns a complete process tree. Cancellation is idempotent and resolves only after the tree is gone or a bounded termination failure is reported. Output retained in memory is bounded while progress events may continue to stream.

`GitService` has one checked command boundary. A non-zero exit becomes a typed Git error containing the command, code, and bounded diagnostic output. Probe methods such as ref existence explicitly opt into accepted non-zero codes. A build records the expected commit and verifies the actual checked-out commit before building, so a failed switch or merge cannot silently deploy the wrong source.

Dependency reuse fingerprints the external package-manager runtime actually invoked, including Node version, package-manager version, lockfile, and relevant manager configuration files. Release reuse is keyed by the final archive SHA-256, not by branch name and abbreviated commit alone.

### 3. Local transaction and recovery

The orchestrator models compensation as an ordered transaction. Concurrent preparation may use `Promise.allSettled`, but compensation is serialized and awaited. Local artifact and dependency restoration are idempotent: a completed restore is a no-op, and a missing backup never causes the current live directory to be moved or deleted.

Recovery journals use explicit phases and record every owned path. Manual recovery validates that a backup exists before touching the current path. Repeating the same recovery action produces the same safe result. The application takes a Windows single-instance lock, and deployment/recovery operations take resource locks so two flows cannot mutate the same project or remote target concurrently.

### 4. Remote transaction state machine

Remote script generation is separated from SSH transport and tested as executable shell using `sh -n`. Each deployment has a manifest and phases equivalent to `prepared`, `activated`, `verified`, `cleaned`, `rolledBack`, `partial`, and `uncertain`.

Tool-owned control data lives outside the served target, under a sibling root derived from the target parent and basename. It contains incoming archives, releases, backups, manifests, and an atomic lock directory. The lock records deployment identity and is removed only by its owner. Stale-lock recovery is explicit rather than silently stealing a live lock.

Replace deployment stages and validates before rename activation. Versioned rollback is syntactically valid, idempotent, and proves the active target after restoration. In-place deployment prepares packages outside the web root, performs no target mutation during `prepare`, and reports partial success after overlay mutation because exact rollback is unavailable.

Merge deployment copies the current target into a same-filesystem stage, overlays the new artifact there, validates all required files, renames the current target to a backup, and renames the stage into place. If the second rename fails while the connection is known alive, it immediately restores the backup. If connection loss prevents proof, the result is `uncertain` and the manifest supplies recovery commands. The backup is removed only after health verification.

Health checks require a URL when enabled, retry at a configured interval until timeout, and preserve the final failure detail. `requiredFiles` contains at least one safe relative path, and every configured required file is checked locally and remotely.

SSH preflight proves every required capability independently, including `tar`, checksum tooling, shell, filesystem operations, and writable control/target parents. A missing tool cannot be hidden by the exit status of a later command. A missing SSH exit code is an error, not code 0. SFTP progress uses the library's cumulative transferred byte count. Command output and IPC progress history are bounded.

### 5. Configuration, UI, archive, and Electron security

Schema v2 has one runtime authority in Zod. JSON Schema is generated from that authority or checked for exact parity in tests. Migration v1 to v2 is deterministic, creates a timestamped backup beside the source, validates the result before replacement, and persists atomically. Unknown future versions are rejected read-only.

Every configuration field either has implemented semantics or is removed through migration with an explicit warning. Source-changing options define exact dirty-worktree, stash, uncommitted-content, allowed-ref, submodule, checkout-mode, and Node-version behavior. Unsupported combinations fail before any mutation.

The branch picker keeps draft text separate from committed configuration. Escape, outside click, or invalid text restores the committed selection. Switching configuration does not clear dirty state until the requested configuration has loaded successfully. Host fingerprints are saved only through an explicit, successful persistence action, and busy state disables every conflicting deploy/recovery action.

The renderer has a restrictive Content Security Policy. Main-process navigation and new-window handlers deny unexpected destinations. Every privileged IPC handler validates the sender and parses input with a concrete schema before it can access the filesystem, Git, commands, secrets, or SSH.

The deploy archive never injects or overwrites an application-owned `release.json`. Deployment metadata is a namespaced sidecar/control-plane manifest and excludes absolute local paths and secrets. Duplicate archive entries are rejected.

### 6. Maintainability, history, and distribution

Deployment logs and outcomes are persisted with secret redaction and bounded retention: at most 500 records or 90 days, whichever removes a record first. In-memory stdout/stderr remain bounded independently of persisted structured events.

The large renderer and service modules are split along existing behavior boundaries into focused hooks, components, script builders, state machines, and adapters. Renderer behavior receives Testing Library coverage. Webpack configurations are created from factories so renderer rules/plugins cannot mutate main-process configuration by shared reference.

Windows packaging retains only the Squirrel maker, prunes unneeded locales to `zh-CN` and `en-US`, and separates unsigned verification from optional signing/publishing. README and recovery documentation describe the transaction states, configuration migration, supported platforms, security model, and operator recovery steps.

## Milestones and Goal Coverage

### M0: Release freeze

- G00: Mark the current build non-releasable until the packaged startup, Git exit, rollback syntax, merge transaction, cancellation, and recovery blockers have regression coverage and pass.

### M1: Windows runtime and build gates

- G01: Correct packaged renderer loading and non-zero startup exit.
- G02: Add a deterministic packaged EXE smoke test and `package:verify` command.
- G03: Move the maintained toolchain to Node.js 24, align Node types, and remove the Vitest module-loader warning.
- G04: Add Windows CI for lint, typecheck, tests, packaging, and EXE smoke, plus Linux shell syntax validation for generated scripts.

### M2: Command, Git, and build source correctness

- G05: Terminate the complete Windows command tree within the cancellation budget and return typed termination outcomes.
- G06: Enforce checked Git exit codes with explicit probe exceptions.
- G07: Verify exact build source commit and prevent wrong-branch deployment.
- G08: Fingerprint the external Node/package-manager environment used for dependency reuse.

### M3: Remote deployment transactions

- G09: Extract pure remote script builders and validate every generated script with `sh -n`.
- G10: Introduce the remote deployment state machine and `uncertain` outcome.
- G11: Add the sibling control directory, atomic target lock, and deployment manifest.
- G12: Implement transactional merge with a real backup and rollback.
- G13: Make versioned replace rollback syntactically valid and idempotent.
- G14: Use artifact SHA-256 as release identity and reuse proof.
- G15: Make in-place preparation non-mutating and move its packages outside the web root.
- G16: Enforce health/required-file configuration and retry health checks through timeout.
- G17: Correct SSH capability checks, null exit handling, SFTP progress, and output bounds.

### M4: Local recovery and concurrency

- G18: Serialize compensation after concurrent work settles.
- G19: Make local artifact/dependency restoration idempotent.
- G20: Rewrite manual recovery so a missing backup cannot destroy current data.
- G21: Add single-instance and project/remote resource locks.

### M5: Configuration, UI, and security

- G22: Implement atomic v1-to-v2 migration with backup and future-version rejection.
- G23: Implement or migrate away every no-op configuration field with documented semantics.
- G24: Generate JSON Schema from Zod or prove parity automatically.
- G25: Fix branch-picker, configuration switching, fingerprint persistence, and conflicting-action UI behavior with renderer tests.
- G26: Add CSP, navigation/window restrictions, IPC sender checks, and IPC input schemas.
- G27: Move deployment metadata to a collision-free sidecar without local path leakage.

### M6: Maintainability and distribution

- G28: Persist bounded, redacted deployment history and bound live command output.
- G29: Split the renderer and high-complexity services into focused units with behavior tests.
- G30: Isolate Webpack configuration objects, remove unused makers, prune locales, and keep signing/publishing as separate explicit operations.
- G31: Update README, configuration, state-machine, and recovery documentation.

### M7: End-to-end release proof

- G32: Exercise the approved end-to-end matrix: source failures, build/upload/cancel, replace/atomic/merge rollback, in-place partial outcome, SSH uncertainty, recovery repetition, configuration migration, metadata collision, and packaged EXE startup.
- G33: Require clean lint, typecheck, unit/integration tests, package verification, shell syntax checks, `git diff --check`, and a final architecture/security review before release.

## Error and Outcome Contract

Every deployment result is one of:

- `success`: activation and verification were proved, cleanup completed or produced only a separately reported cleanup warning.
- `rolledBack`: activation failed or verification failed, and the prior state was positively restored and verified.
- `partialSuccess`: an explicitly non-rollbackable strategy mutated the target and subsequent verification failed.
- `cancelled`: cancellation was observed before any untracked mutation, or all mutations were positively compensated.
- `failed`: no target mutation occurred, or a local/remote failure was positively contained.
- `uncertain`: the connection or process boundary was lost after a mutation may have occurred and current state cannot be proved.

No code path may map an unknown exit status or unknown remote state to success.

## Verification Strategy

- Unit tests cover pure path, migration, state-machine, script, command, and UI-state functions.
- Integration tests use real local Git repositories and real child process trees where possible.
- Generated POSIX scripts are written to temporary files and checked with `sh -n`; tests never rely only on substring assertions.
- Packaged smoke verification launches the real Windows EXE from `out/` with isolated user data.
- Remote end-to-end tests use a disposable Linux target or container and verify filesystem state before and after each failure injection.
- Each milestone ends with `npm run lint:check`, `npm run typecheck`, relevant focused tests, the full test suite, and `git diff --check`.
- G33 is complete only when every G00-G32 acceptance condition has authoritative evidence; a passing subset does not prove the full objective.

## Explicit Non-Goals

- No macOS or Linux desktop packaging.
- No automatic production publish, code-signing purchase, credential enrollment, or remote deployment against a user-owned server during implementation.
- No renderer sandbox relaxation to make startup or IPC easier.
- No claim of rollback when state is partial or uncertain.
