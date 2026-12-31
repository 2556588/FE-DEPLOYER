# Remote Branch Auto Deploy Implementation Plan

> **历史计划存档：** 本文只记录当时实施过程的计划与勾选进度，复选框不代表当前代码或需求现状；现状请以 README、CHANGELOG 以及当前源码与测试为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-config remote branch monitoring that can prompt before deployment or deploy automatically with Git commit messages as release notes.

**Architecture:** Extend the existing config model and renderer settings. Add Git commit-range inspection and a main-process monitor that persists successful deployment checkpoints, coordinates with active deployments, and sends validated IPC events to the renderer. Both prompted and automatic updates use the existing deployment start flow.

**Tech Stack:** Electron, TypeScript, React, Zod, Vitest, existing GitService/DeploymentOrchestrator/IPC.

**Spec:** `docs/superpowers/specs/2026-12-18-remote-branch-auto-deploy-design.md`

## Global Constraints

- Monitoring is disabled by default for every config; the polling interval defaults to 5 minutes.
- Monitoring only applies to an explicitly selected Git branch and runs while the desktop app is open.
- A blank release note uses generated commit records; a failed, cancelled, or skipped deployment never advances the successful commit checkpoint.
- The monitor must use existing deployment validation and must not bypass `requireDeployConfirm`, host trust, credentials, health checks, or rollback behavior.
- The first release only deploys the default environment for a multi-environment config.

## Review Focus

- A first run, changed branch/remote, or missing checkpoint must establish a baseline without publishing historical commits; test initial baseline and target identity changes.
- Fetch errors, force-pushes, deleted refs, and non-ancestor checkpoints must not create false success or silently advance the checkpoint; test each branch resolution failure and divergence behavior.
- Auto deploy conflicts with `requireDeployConfirm`; test that the mode cannot silently bypass that confirmation.
- Cancellation, app restart, and repeat polls must not lose updates or spawn duplicate prompts/deployments; test pending notification and single-flight behavior.
- Existing manual deployments and old config files must retain their behavior; test backward-compatible config parsing and shared deployment locks.

---

## File Map

- `src/shared/config-types.ts`, `src/shared/config-schema.ts`: add typed monitor settings, defaults, and validation.
- `src/shared/ipc-types.ts`, `src/main/ipc/schemas.ts`, `src/preload.ts`, `src/main/ipc/handlers.ts`: expose monitor state/actions and validate all renderer requests/events.
- `src/main/services/git-service.ts`: resolve remote branch commits and produce ordered commit summaries since a checkpoint.
- `src/main/services/branch-monitor-service.ts` (new): polling lifecycle, checkpoint persistence, notification state, duplicate suppression, and deployment coordination.
- `src/index.ts`: create/start/stop the monitor with app lifecycle and register IPC dependencies.
- `src/renderer/App.tsx`: per-config controls, monitor status, and review/publish prompt.
- `schemas/fe-deploy.schema.json`: publish the matching JSON Schema fields.
- `tests/config-schema.test.ts`, `tests/git-service.test.ts`, `tests/branch-monitor-service.test.ts` (new), `tests/ipc-schemas.test.ts`, `tests/renderer-state.test.tsx`: behavioral coverage.

### Task 1: Config model, validation, and settings controls

**Files:**
- Modify: `src/shared/config-types.ts`
- Modify: `src/shared/config-schema.ts`
- Modify: `src/renderer/App.tsx`
- Modify: `schemas/fe-deploy.schema.json`
- Test: `tests/config-schema.test.ts`
- Test: `tests/renderer-state.test.tsx`

**Interfaces:**
- Add `BranchMonitorConfig { enabled: boolean; intervalMinutes: number; autoDeploy: boolean }` to `StoredDeployConfig` and `PublicDeployConfig` as `branchMonitor`.
- Default to `{ enabled: false, intervalMinutes: 5, autoDeploy: false }`; validate interval from 1 through 1440 inclusive.

- [ ] Add schema tests for legacy config defaults, invalid intervals, and persistence of enabled mode.
- [ ] Add renderer tests for toggling monitor/auto mode and configuring interval; verify auto mode is disabled when monitoring is off and non-branch refs cannot enable monitoring.
- [ ] Implement config model/schema defaults and UI controls in the existing “分支与 Codeup” section; show an explicit unsupported-ref hint for tag/commit/workspace.
- [ ] Update JSON Schema and run `npm test -- tests/config-schema.test.ts tests/renderer-state.test.tsx`.

### Task 2: Git branch comparison and release note generation

**Files:**
- Modify: `src/main/services/git-service.ts`
- Test: `tests/git-service.test.ts`

**Interfaces:**
- Add `getRemoteBranchCommit(directory: string, remote: string, branch: string, signal?: AbortSignal): Promise<string>`; it fetches the requested remote and returns the resolved commit SHA.
- Add `getCommitSummaries(directory: string, fromCommit: string, toCommit: string, signal?: AbortSignal): Promise<Array<{ sha: string; subject: string }>>`; order oldest first, use short SHA, and fail with a user-facing error when `fromCommit` is not an ancestor of `toCommit`.

- [ ] Add tests for no updates, multiple summaries in chronological order, remote ref missing, fetch failure, and diverged/non-ancestor checkpoint.
- [ ] Implement both methods using the existing command runner and argument-safe Git calls.
- [ ] Run `npm test -- tests/git-service.test.ts`.

### Task 3: Main-process monitor and durable checkpoint state

**Files:**
- Create: `src/main/services/branch-monitor-service.ts`
- Modify: `src/index.ts`
- Modify: `src/main/ipc/handlers.ts`
- Test: `tests/branch-monitor-service.test.ts` (new)

**Interfaces:**
- Define `BranchMonitorService` with `start(): void`, `stop(): void`, `checkNow(configId: string): Promise<void>`, and `resolvePending(configId: string, outcome: 'deployed' | 'dismissed'): Promise<void>`.
- Inject config listing/loading, `GitService`, existing deploy-start callback, app data path, event emitter, and timer functions for deterministic tests.
- Persist state in a dedicated JSON file under Electron userData, keyed by config ID plus remote/ref, with `checkpointCommit`, `pendingCommit`, and `lastError`.

- [ ] Test initial baseline without deployment; update detection and generated notes; checkpoint advancement only after success; failed/cancelled deployment retry; identity change baseline reset; one in-flight check per config; skip while same project is deploying; auto mode behavior; `requireDeployConfirm` conflict; stop/start lifecycle.
- [ ] Implement polling at each config's interval, immediate first check, successful checkpoint persistence, and pending notification deduplication. Leave state unchanged on fetch/deploy failure except `lastError`.
- [ ] Wire service creation/start/stop to the Electron app lifecycle and existing deployment resource lock; use only default environment in v1.
- [ ] Run `npm test -- tests/branch-monitor-service.test.ts`.

### Task 4: IPC and renderer prompt for updates

**Files:**
- Modify: `src/shared/ipc-types.ts`
- Modify: `src/main/ipc/schemas.ts`
- Modify: `src/preload.ts`
- Modify: `src/main/ipc/handlers.ts`
- Modify: `src/renderer/App.tsx`
- Test: `tests/ipc-schemas.test.ts`
- Test: `tests/renderer-state.test.tsx`

**Interfaces:**
- Expose `branchMonitor.getStatus(): Promise<BranchMonitorStatus[]>`, `branchMonitor.checkNow(configId: string): Promise<void>`, `branchMonitor.resolve(configId: string, action: 'publish' | 'later' | 'disable', releaseNotes?: string): Promise<void>`, and `branchMonitor.onUpdate(callback): unsubscribe` on `window.feDeployer`.
- `BranchMonitorStatus` contains config ID, branch, phase (`idle | checking | updateAvailable | deploying | error`), pending commit, commit summaries, and last error (if any).

- [ ] Add IPC schema tests for unknown config IDs, invalid actions, and release notes over 4096 characters.
- [ ] Add renderer tests for update prompt, generated note prefill, edited notes passed to existing deploy flow, blank input falling back to generated notes, later/dismiss behavior, and disabling monitor.
- [ ] Implement safe IPC and renderer event handling; show config/branch/commit count, generated notes, and actions “发布”“稍后”“取消监听”. Keep a dismissed update pending without repeating a modal each poll; re-show on next app launch.
- [ ] For auto mode, invoke existing deploy flow with generated notes. Refuse auto mode when effective `requireDeployConfirm` is true; surface the reason in settings and status.
- [ ] Run `npm test -- tests/ipc-schemas.test.ts tests/renderer-state.test.tsx`.

### Task 5: Integration verification and documentation

**Files:**
- Modify: `README.md`
- Test: existing full test and static verification commands.

- [ ] Document per-config monitoring, 5-minute default, app-open requirement, default-environment-only behavior, generated release notes, and production-confirmation restriction.
- [ ] Run `npm run verify:static` and resolve regressions.
- [ ] Review the final diff for generated config schema consistency and confirm manual deployment behavior remains unchanged.
