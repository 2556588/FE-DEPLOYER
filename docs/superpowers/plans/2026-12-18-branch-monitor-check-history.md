# Branch Monitor Check History Implementation Plan

> **历史计划存档：** 本文只记录当时实施过程的计划与勾选进度，复选框不代表当前代码或需求现状；现状请以 README、CHANGELOG 以及当前源码与测试为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist and display the most recent 50 branch monitor checks for each config, including no-update and skipped checks.

**Architecture:** Extend the existing per-config checkpoint record with a bounded check-history array in `branch-monitor-state.json`. Expose read and immediate-check IPC through the existing service, then render a compact history beneath each config’s monitor settings.

**Tech Stack:** Electron, TypeScript, React, existing BranchMonitorService/IPC, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-18-branch-monitor-check-history-design.md`

## Global Constraints

- Keep at most 50 records per config, newest first; store ISO timestamps and format local time in the renderer.
- Persist records under Electron `userData/branch-monitor-state.json`; do not write project files or store credentials/full command output.
- Record actual monitor checks, including baseline, unchanged remote, update found, auto deploy success/failure, check failure, and project-busy skips.
- A log write failure must not block deployment or advance/undo a checkpoint.
- Config deletion removes that config’s monitor checkpoint and check history.

## Review Focus

- Simultaneous timer/manual checks must not create duplicate records; verify single-flight check behavior.
- Failed check/history persistence must not advance checkpoints or interrupt deployment; verify independently.
- Config deletion and remote/ref changes must not show stale history as current; verify identity filtering and cleanup.

---

### Task 1: Persist bounded check records from the monitor service

**Files:**
- Modify: `src/main/services/branch-monitor-service.ts`
- Test: `tests/branch-monitor-service.test.ts`

**Interfaces:**
- Add `BranchMonitorCheckRecord` with `checkedAt`, `configId`, `branch`, optional `remoteCommit`/`checkpointCommit`, `outcome`, optional `commitCount` and `message`.
- Add `getHistory(configId: string): Promise<BranchMonitorCheckRecord[]>` and `removeConfig(configId: string): Promise<void>`.
- Outcomes: `baseline | unchanged | updateAvailable | publishSuccess | publishFailed | checkFailed | skippedBusy | invalidTarget`.

- [ ] Test each outcome, newest-first ordering, 50-entry cap, and single record for one check.
- [ ] Implement best-effort append/persist without changing checkpoint semantics.
- [ ] Run the focused BranchMonitorService test file.

### Task 2: Expose history and immediate check through IPC

**Files:**
- Modify: `src/shared/config-types.ts`
- Modify: `src/shared/ipc-types.ts`
- Modify: `src/main/ipc/schemas.ts`
- Modify: `src/main/ipc/handlers.ts`
- Modify: `src/preload.ts`
- Test: `tests/ipc-schemas.test.ts`

**Interfaces:**
- Add `branchMonitor.getHistory(configId)` to the preload API.
- Keep `branchMonitor.checkNow(configId)` as the immediate-check action; validate IDs through existing IPC schemas.

- [ ] Test history config ID validation and result shape serialization.
- [ ] Implement read-history IPC and call `removeConfig` after successful config deletion.
- [ ] Run IPC schema tests and typecheck.

### Task 3: Show check history in the config settings

**Files:**
- Modify: `src/renderer/App.tsx`
- Modify: `src/index.css`
- Modify: `tests/renderer-state.test.tsx`

- [ ] Test records render in newest-first order, empty state, outcome labels, and immediate check action.
- [ ] Add a compact, scrollable “最近检查” list beneath monitor controls; include timestamp, branch, outcome, and concise detail.
- [ ] Add “检查一次” and reload the list after the check completes; refresh on monitor update events.
- [ ] Run renderer tests and lint.

### Task 4: Documentation and full verification

**Files:**
- Modify: `README.md`

- [ ] Document where the records are stored and which outcomes are retained.
- [ ] Run `npm run verify:static` and review the final diff.
