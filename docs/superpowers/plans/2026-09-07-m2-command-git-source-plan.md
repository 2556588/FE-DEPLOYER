# M2 Command, Git, and Source Identity Implementation Plan

> **历史计划存档：** 本文只记录当时实施过程的计划与勾选进度，复选框不代表当前代码或需求现状；现状请以 README、CHANGELOG 以及当前源码与测试为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every local command and Git operation fail explicitly when it fails, preserve cancellation semantics, and prove that the artifact was built from the selected source with the same external toolchain.

**Architecture:** Keep process spawning in `CommandRunner`, expose typed termination and bounded diagnostics at that boundary, and let `GitService` decide which probe exit codes are acceptable. The orchestrator/build layer records and verifies the selected commit immediately before packaging; dependency markers include the runtime and package-manager environment actually used.

**Tech Stack:** TypeScript, Node.js 24, Windows `cmd.exe`/`taskkill`, Git CLI, npm/pnpm/Yarn/Bun, Electron Forge, Vitest.

**Spec:** `docs/superpowers/specs/2026-09-04-production-hardening-design.md`

## Global Constraints

- The desktop client supports Windows only and remote hosts are Linux POSIX systems.
- Node.js `24.19.0` is the maintained build and CI runtime.
- A command cancellation result is never reported as successful; the result records `cancelled` or `timedOut` and bounded diagnostics.
- A non-zero Git exit is an error except for explicitly declared probe exit codes.
- The build must verify the actual checked-out commit equals the selected `GitSessionState.targetCommit` immediately before packaging.
- Dependency reuse fingerprints Node, package-manager name/version, lockfiles, manager configuration, install command, platform, and architecture.
- Existing user-visible Chinese errors remain actionable and must include the command or source identity when relevant.
- Every production behavior change has a failing regression test first.

---

### Task 1: Make command cancellation typed, bounded, and tree-safe

**Files:**
- Modify: `src/main/services/command-runner.ts`
- Modify: `tests/command-runner.test.ts`

**Interfaces:**
- Produces `CommandResult.termination?: 'cancelled' | 'timedOut'`.
- Produces `CommandRunOptions.maxOutputBytes?: number` with a default of `262144`.
- Preserves `CommandResult.code`, `signal`, `stdout`, and `stderr`.

- [ ] **Step 1: Write failing tests for typed cancellation and bounded output**

Use the real Windows npm fixture already in the suite. Assert that an aborted command returns a non-zero code, `termination: 'cancelled'`, and resolves within five seconds outside the sandbox. Add a child that writes 400 KiB and assert returned stdout and stderr are each at most 262144 bytes while `onOutput` still receives data. Add a timeout fixture and assert `termination: 'timedOut'`.

```ts
expect(result.termination).toBe('cancelled');
expect(Date.now() - startedAt).toBeLessThan(5000);
expect(result.stdout.length).toBeLessThanOrEqual(262144);
expect(timeoutResult.termination).toBe('timedOut');
```

- [ ] **Step 2: Run focused tests and verify RED**

Run: `npx vitest run tests/command-runner.test.ts`

Expected: the new termination assertions fail because the current result has no termination field and output is unbounded.

- [ ] **Step 3: Implement typed lifecycle and bounded capture**

Track `terminationReason` before invoking the idempotent tree terminator. Set it to `cancelled` from the abort listener and `timedOut` from the timeout callback. Resolve only from the child `close` event, include the reason in `CommandResult`, and cap retained output by keeping the newest bytes while forwarding every chunk to `onOutput`. Await/record taskkill errors in the result diagnostics instead of turning a killed process into code 0.

- [ ] **Step 4: Run focused tests outside the sandbox and verify GREEN**

Run: `npx vitest run tests/command-runner.test.ts`

Expected: all command-runner tests pass in the Windows host, including the five-second process-tree budget, typed cancellation, timeout, and output bounds.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/main/services/command-runner.ts tests/command-runner.test.ts
git commit -m "fix(commands): report bounded cancellation outcomes"
```

### Task 2: Enforce checked Git exits with explicit probes

**Files:**
- Modify: `src/main/services/git-service.ts`
- Modify: `tests/git-service.test.ts`
- Modify: `src/shared/errors.ts`

**Interfaces:**
- Produces `GitCommandError` with `code`, `command`, `cwd`, and bounded output.
- Produces `GitRunOptions.acceptExitCodes?: readonly number[]` for probes.
- `GitService.refExists` accepts exit code 1 only; fetch, switch, merge, restore, and status accept only 0.

- [ ] **Step 1: Write failing tests for non-zero command handling**

Use a fake `CommandRunner` that returns code 128 for fetch/switch and code 1 for `show-ref`. Assert fetch rejects with `GitCommandError`, while `resolveRef` continues after the declared missing-ref probe and ultimately throws `ref-not-found`.

```ts
await expect(service.fetch(directory)).rejects.toMatchObject({ code: 'git-command-failed' });
await expect(service.resolveRef(directory, 'missing', 'branch')).rejects.toMatchObject({ code: 'ref-not-found' });
```

- [ ] **Step 2: Run focused tests and verify RED**

Run: `npx vitest run tests/git-service.test.ts`

Expected: the fake non-zero fetch currently resolves successfully and ref probing cannot distinguish a failed Git operation from a missing ref.

- [ ] **Step 3: Implement the checked Git boundary**

Add `run(directory, args, signal, options)` that calls `CommandRunner`, accepts only zero unless `acceptExitCodes` contains the result code, and throws `GitCommandError` with `formatCommand`, cwd, code, and the last bounded diagnostic output. Keep cancellation propagation as `UserFacingError('cancelled', ...)`. Have `refExists` pass `[1]`; no other call site passes an accepted non-zero code.

- [ ] **Step 4: Run Git tests and the existing real-repository integration tests**

Run: `npx vitest run tests/git-service.test.ts`

Expected: PASS, including clean branch switch/restore and dirty-worktree protection.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/main/services/git-service.ts src/shared/errors.ts tests/git-service.test.ts
git commit -m "fix(git): reject failed commands at the service boundary"
```

### Task 3: Verify the exact source commit before packaging

**Files:**
- Modify: `src/main/services/build-service.ts`
- Modify: `src/main/services/deployment-orchestrator.ts`
- Modify: `tests/build-service.test.ts`
- Modify: `tests/deployment-orchestrator.test.ts`

**Interfaces:**
- Produces `BuildService.assertSourceCommit(git: GitService, gitState: GitSessionState, signal?: AbortSignal): Promise<void>`.
- Consumes `GitSessionState.targetCommit` and `GitSessionState.originalCommit`.
- Packaging calls the assertion after build/validation and before `ArchiveService.create`.

- [ ] **Step 1: Write failing source-mismatch tests**

Add a fake Git service whose current commit differs from `gitState.targetCommit`. Assert packaging rejects with a source-mismatch error and `ArchiveService.create` is never called. Add a successful exact-commit case.

```ts
await expect(build.assertSourceCommit(fakeGit, { targetCommit: expected, ...state })).rejects.toMatchObject({ code: 'source-mismatch' });
expect(archive.create).not.toHaveBeenCalled();
```

- [ ] **Step 2: Run focused tests and verify RED**

Run: `npx vitest run tests/build-service.test.ts tests/deployment-orchestrator.test.ts`

Expected: the mismatch currently proceeds to archive creation because only the current status is read for release naming.

- [ ] **Step 3: Implement exact commit verification and error propagation**

For a Git source with a selected target, call `git.getStatus` immediately after artifact validation and compare `currentCommit` to `targetCommit`. Throw `UserFacingError('source-mismatch', ...)` with expected and actual commits on mismatch. For workspace builds, use the recorded current commit and do not invent a selected target. Keep original-branch restoration in the existing compensation path.

- [ ] **Step 4: Run focused tests and verify GREEN**

Run: `npx vitest run tests/build-service.test.ts tests/deployment-orchestrator.test.ts`

Expected: PASS and no archive is created for a mismatch.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/main/services/build-service.ts src/main/services/deployment-orchestrator.ts tests/build-service.test.ts tests/deployment-orchestrator.test.ts
git commit -m "fix(build): verify selected source before archiving"
```

### Task 4: Fingerprint the actual package-manager environment

**Files:**
- Modify: `src/main/services/build-service.ts`
- Modify: `tests/build-service.test.ts`

**Interfaces:**
- Produces `calculateDependencyFingerprint(directory: string, project: ProjectConfig, runtime?: DependencyRuntime): Promise<string>`.
- Produces `DependencyRuntime` fields `nodeVersion`, `packageManager`, `packageManagerVersion`, `platform`, and `arch`.
- Marker reuse changes when `npmrc`, `yarnrc`, `pnpmfile`, manager version, or the effective install command changes.

- [ ] **Step 1: Write failing fingerprint tests**

Create a temporary project with `package.json`, `package-lock.json`, and `.npmrc`. Compute a fingerprint, change only `.npmrc`, and assert it changes. Inject two runtime descriptors with the same lockfile but different package-manager versions and assert different fingerprints.

```ts
expect(await calculateDependencyFingerprint(directory, project, { ...runtime, packageManagerVersion: '10.8.2' }))
  .not.toBe(await calculateDependencyFingerprint(directory, project, { ...runtime, packageManagerVersion: '11.0.0' }));
```

- [ ] **Step 2: Run focused tests and verify RED**

Run: `npx vitest run tests/build-service.test.ts`

Expected: the current fingerprint ignores manager configuration and uses the Electron main process's `process.version`, so these fixtures collide.

- [ ] **Step 3: Implement runtime collection and fingerprint inputs**

Resolve the effective manager before install. Query its version through `CommandRunner` (`npm --version`, `pnpm --version`, `yarn --version`, or `bun --version`) in the project environment, pass the collected descriptor into fingerprint calculation, and include manager config files when present. Keep missing files represented by stable names so adding a file changes the digest. Never include credentials from config contents in logs or markers; hash bytes only.

- [ ] **Step 4: Run build tests and static checks**

Run: `npx vitest run tests/build-service.test.ts`

Run: `npm run typecheck`

Expected: PASS with stable reuse for identical inputs and cache misses for any changed runtime input.

- [ ] **Step 5: Commit Task 4**

```bash
git add src/main/services/build-service.ts tests/build-service.test.ts
git commit -m "fix(build): fingerprint the effective package manager"
```

### Task 5: M2 verification

**Files:**
- Review: all M2 files.

- [ ] **Step 1: Run focused tests**

Run: `npx vitest run tests/command-runner.test.ts tests/git-service.test.ts tests/build-service.test.ts tests/deployment-orchestrator.test.ts`

- [ ] **Step 2: Run all quality gates**

Run: `npm run lint:check`

Run: `npm run typecheck`

Run: `npm test`

- [ ] **Step 3: Confirm cancellation and source evidence**

Run the Windows command-tree test outside the sandbox and capture its elapsed time and `termination` result. Run the mismatch integration test and confirm the archive create spy has zero calls.

- [ ] **Step 4: Inspect repository integrity**

Run: `git diff --check`

Run: `git status --short`

Expected: no unrelated files or generated artifacts are tracked, and all four M2 goals have tests proving their external behavior.
