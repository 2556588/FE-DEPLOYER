# In-place Deployment Implementation Plan

> **历史计划存档：** 本文只记录当时实施过程的计划与勾选进度，复选框不代表当前代码或需求现状；现状请以 README、CHANGELOG 以及当前源码与测试为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upload each frontend archive beneath the configured remote publish directory, validate it, overlay-extract it without symlinks or whole-directory replacement, and retain at least the current and previous packages.

**Architecture:** Keep `inplace` as a separate deployment strategy. Store tool-owned packages under `<remotePath>/.fe-deployer/packages`, upload through `.part` files, separate validation/finalization from extraction, and prune only after the health check succeeds. In-place failures after extraction begins are reported as partial success because this strategy has no exact automatic rollback.

**Tech Stack:** Electron, TypeScript, React, ssh2/SFTP, POSIX remote shell, tar, Vitest, ESLint.

**Spec:** Approved in-thread design from 2026-08-31, titled “原地解压并保留压缩包”.

## Global Constraints

- Preserve existing user changes in `src/main/services/remote-deploy-service.ts`, `src/renderer/App.tsx`, and `tests/remote-deploy-service.test.ts` while improving them.
- In-place deployment must never create a symbolic link or replace/move the complete remote publish directory.
- The publish target must be a real directory; an existing symbolic-link target must fail before upload with a clear message.
- Package retention counts the current package and must retain at least two packages.
- Cleanup may delete only tool-owned `fe-deployer-*.tar.gz` and matching checksum files beneath `<remotePath>/.fe-deployer/packages`.
- Package pruning runs only after health-check success through `cleanup()`.
- Do not create commits unless the user explicitly requests them because the worktree already contains user-owned changes.

---

### Task 1: Define the remote package lifecycle with tests

**Files:**
- Modify: `tests/remote-deploy-service.test.ts`
- Modify: `src/main/services/remote-deploy-service.ts`

**Interfaces:**
- Consumes: `RemoteDeployOptions`, `RemoteDeploymentState`, and `SshConnection`.
- Produces: `RemoteDeploymentState.packageRootPath?: string`, `targetMutationStarted?: boolean`, and `RemoteInplaceDeploymentError`.

- [ ] **Step 1: Write failing tests for package placement and atomic upload**

Add expectations that an in-place deployment uploads to a unique path ending in `.fe-deployer/packages/fe-deployer-<release>-<timestamp>.tar.gz.part`, writes a `.sha256.part`, validates before extraction, renames both files to their final names, and extracts from the final package without `ln -s` or moving the target directory.

```ts
expect(uploads[0]).toMatch(/^\/srv\/site\/\.fe-deployer\/packages\/fe-deployer-release-\d+\.tar\.gz\.part$/u);
expect(commands.join('\n')).toContain('tar -tzf "$package_part"');
expect(commands.join('\n')).toContain('tar -xzf "$package" -C "$target"');
expect(commands.join('\n')).not.toContain('ln -s');
```

- [ ] **Step 2: Run the focused test and confirm it fails for the old root-level package path**

Run: `npx vitest run tests/remote-deploy-service.test.ts`

Expected: FAIL because the current implementation uploads `/srv/site/release.tar.gz` directly and prunes during preparation.

- [ ] **Step 3: Implement package paths, preflight, `.part` upload, validation/finalization, and extraction**

Use a unique in-place package ID and tool-owned package directory:

```ts
const packageId = `${safeRelease}-${Date.now()}`;
const packageRootPath = `${targetPath}/.fe-deployer/packages`;
const packagePath = `${packageRootPath}/fe-deployer-${packageId}.tar.gz`;
const uploadPackagePath = `${packagePath}.part`;
```

Run a preflight that rejects `-L "$target"`, creates the real target and package directory, upload both `.part` files, validate SHA/tar, rename to final paths, then run a separate overlay extraction command.

- [ ] **Step 4: Run the focused tests and confirm green**

Run: `npx vitest run tests/remote-deploy-service.test.ts`

Expected: PASS.

### Task 2: Make retention safe and post-health-check only

**Files:**
- Modify: `tests/remote-deploy-service.test.ts`
- Modify: `src/main/services/remote-deploy-service.ts`

**Interfaces:**
- Consumes: `RemoteDeploymentState.packageRootPath` and `keepReleases`.
- Produces: an in-place retention command executed by `cleanup()` only.

- [ ] **Step 1: Write failing tests for retention timing and scope**

Assert that `prepare()` contains no pruning, `cleanup()` scans only `/srv/site/.fe-deployer/packages`, only matches `fe-deployer-*.tar.gz`, and uses a minimum retention count of two.

```ts
expect(prepareCommands.join('\n')).not.toContain('count=$((count + 1))');
await service.cleanup(connection, state);
expect(commands.at(-1)).toContain("package_root='/srv/site/.fe-deployer/packages'");
expect(commands.at(-1)).toContain('fe-deployer-*.tar.gz');
expect(commands.at(-1)).toContain('-gt 2');
```

- [ ] **Step 2: Run the focused test and confirm it fails because cleanup is currently a no-op**

Run: `npx vitest run tests/remote-deploy-service.test.ts`

Expected: FAIL because pruning currently occurs inside the prepare script.

- [ ] **Step 3: Move in-place retention to cleanup**

Store `packageRootPath` and `Math.max(2, keepReleases)` in the remote state. Build a retention script that changes into the tool-owned directory, orders only safe `fe-deployer-*.tar.gz` names by modification time, and removes matching package/checksum pairs over the configured count.

- [ ] **Step 4: Run the focused tests and confirm green**

Run: `npx vitest run tests/remote-deploy-service.test.ts`

Expected: PASS.

### Task 3: Report non-rollbackable in-place failures honestly

**Files:**
- Modify: `tests/remote-deploy-service.test.ts`
- Modify: `tests/deployment-orchestrator.test.ts`
- Modify: `src/main/services/remote-deploy-service.ts`
- Modify: `src/main/services/deployment-orchestrator.ts`

**Interfaces:**
- Consumes: `RemoteInplaceDeploymentError.remoteState` and `RemoteDeploymentState.targetMutationStarted`.
- Produces: `partialSuccess` for extraction/health-check failures after an in-place target may have changed.

- [ ] **Step 1: Write failing service and orchestrator tests**

Cover validation failure before extraction, extraction failure after mutation begins, health-check failure after activation, and direct attempts to call `rollback()` for `inplace`.

```ts
await expect(service.rollback(connection, inplaceState)).rejects.toThrow('不支持自动回滚');
expect(result.status).toBe('partialSuccess');
expect(result.message).toContain('原地解压');
```

- [ ] **Step 2: Run both focused suites and confirm the status is incorrectly `rolledBack` today**

Run: `npx vitest run tests/remote-deploy-service.test.ts tests/deployment-orchestrator.test.ts`

Expected: FAIL because current rollback is a no-op that reports success.

- [ ] **Step 3: Add explicit in-place error state and orchestrator handling**

Throw `RemoteInplaceDeploymentError` when the extraction command fails, preserve the finalized package/checksum, and carry the remote state to the orchestrator. Skip rollback for in-place state, append an actionable message, and set `partialSuccess`; keep existing rollback behavior for versioned/staged strategies.

- [ ] **Step 4: Run both focused suites and confirm green**

Run: `npx vitest run tests/remote-deploy-service.test.ts tests/deployment-orchestrator.test.ts`

Expected: PASS.

### Task 4: Align UI and documentation

**Files:**
- Modify: `src/renderer/App.tsx`
- Modify: `README.md`
- Test: `tests/config-schema.test.ts`

**Interfaces:**
- Consumes: existing `deployment.strategy` and `keepReleases` configuration.
- Produces: a minimum visible in-place retention value of two and accurate rollback wording.

- [ ] **Step 1: Write a failing configuration behavior test**

Assert the runtime normalization used by in-place deployment retains at least two packages even if a migrated configuration contains `keepReleases: 0` or `1`.

- [ ] **Step 2: Run the test and confirm it fails against current `Math.max(1, ...)` behavior**

Run: `npx vitest run tests/config-schema.test.ts tests/remote-deploy-service.test.ts`

Expected: FAIL at the minimum-two expectation.

- [ ] **Step 3: Update UI copy and README**

When selecting `inplace`, normalize the visible value to at least two, set the input minimum to two, and state that the strategy overlays files and has no exact automatic rollback. Document package layout, symlink rejection, stale-file behavior, retention timing, and web-server access denial for `.fe-deployer`.

- [ ] **Step 4: Run renderer-adjacent checks**

Run: `npm run typecheck`

Expected: PASS.

### Task 5: Full verification and review

**Files:**
- Review: all modified files

**Interfaces:**
- Consumes: all prior tasks.
- Produces: evidence that the requested behavior is implemented without regressing existing strategies.

- [ ] **Step 1: Run focused tests**

Run: `npx vitest run tests/remote-deploy-service.test.ts tests/deployment-orchestrator.test.ts tests/config-schema.test.ts`

Expected: PASS.

- [ ] **Step 2: Run static verification**

Run: `npm run typecheck`

Run: `npm run lint:check`

Expected: PASS.

- [ ] **Step 3: Run the full suite**

Run: `npm test`

Expected: PASS. If the known Windows command-tree timing test remains flaky, rerun it alone and report it separately without hiding the failure.

- [ ] **Step 4: Review the final diff and worktree**

Run: `git diff --check`

Run: `git status --short`

Confirm no unrelated files changed and no user-owned edits were lost.
