# M1 Windows Runtime and Build Gates Implementation Plan

> **历史计划存档：** 本文只记录当时实施过程的计划与勾选进度，复选框不代表当前代码或需求现状；现状请以 README、CHANGELOG 以及当前源码与测试为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the packaged Windows application start reliably and fail visibly, then enforce that behavior with a real EXE smoke test on the maintained Node.js 24 toolchain and in CI.

**Architecture:** Keep Electron security settings unchanged and isolate renderer-entry parsing from Electron so it can be tested directly. Package verification launches the real produced executable in an explicit smoke mode with disposable user data; the application emits a fixed marker and exits 0 only after the renderer has loaded. The runner rejects early exit, timeout, and missing markers, and CI uses the same local commands developers run.

**Tech Stack:** Electron 44, Electron Forge 7, TypeScript 5, Node.js 24, Vitest 4, GitHub Actions Windows and Ubuntu runners.

**Spec:** `docs/superpowers/specs/2026-09-04-production-hardening-design.md`

## Global Constraints

- The desktop client supports Windows only.
- Remote hosts are Linux systems with a POSIX shell.
- The maintained build and CI runtime is Node.js `24.19.0`; Node.js `20.19.4` is only the recorded starting baseline.
- Keep `sandbox: true`, `contextIsolation: true`, and `nodeIntegration: false`.
- Packaged file entries use `BrowserWindow.loadFile`; development HTTP(S) entries use `BrowserWindow.loadURL`.
- Any startup failure terminates the application with exit code `1`.
- Package verification must launch the real EXE from `out/`, require `FE_DEPLOYER_SMOKE_OK` plus exit code `0`, and may delete only its uniquely created temporary user-data directory.
- Do not sign or publish artifacts.
- All behavior changes follow test-first red-green-refactor cycles.

---

### Task 1: Select a safe renderer loader and fail startup with a non-zero code

**Files:**
- Create: `src/main/renderer-entry.ts`
- Create: `src/main/startup-failure.ts`
- Create: `src/main/startup-smoke.ts`
- Create: `tests/renderer-entry.test.ts`
- Create: `tests/startup-failure.test.ts`
- Create: `tests/startup-smoke.test.ts`
- Modify: `src/index.ts`

**Interfaces:**
- Produces: `resolveRendererEntry(entry: string): { kind: 'url' | 'file'; value: string }`.
- Produces: `loadRendererEntry(window: RendererLoadWindow, entry: string): Promise<void>`.
- Produces: `exitAfterStartupFailure(application: ExitApplication, error: unknown, logger?: Pick<Console, 'error'>): void`.
- Produces: `isStartupSmoke(arguments_: readonly string[]): boolean` and `completeStartupSmoke(application: ExitApplication, output: Pick<NodeJS.WriteStream, 'write'>): void`.
- Consumes: `MAIN_WINDOW_WEBPACK_ENTRY`, Electron `BrowserWindow`, and Electron `app`.

- [ ] **Step 1: Write renderer-entry regression tests**

Add literal cases proving that a development URL remains a URL, malformed Forge output such as `file://D:\\apps\\fe-deployer\\index.html` becomes `D:\\apps\\fe-deployer\\index.html`, a well-formed `file:///D:/apps/fe-deployer/index.html` becomes a native Windows file path, and an unsupported remote scheme is rejected. Test `loadRendererEntry` with a small state-recording fake so the observable method choice is `loadURL` for HTTP and `loadFile` for packaged files.

```ts
expect(resolveRendererEntry('http://localhost:3000/main_window')).toEqual({
  kind: 'url',
  value: 'http://localhost:3000/main_window',
});
expect(resolveRendererEntry('file://D:\\apps\\fe-deployer\\index.html')).toEqual({
  kind: 'file',
  value: 'D:\\apps\\fe-deployer\\index.html',
});
await loadRendererEntry(fakeWindow, 'file://D:\\apps\\fe-deployer\\index.html');
expect(fakeWindow.loadedFile).toBe('D:\\apps\\fe-deployer\\index.html');
expect(fakeWindow.loadedUrl).toBeUndefined();
```

- [ ] **Step 2: Run the renderer-entry test and verify RED**

Run: `npx vitest run tests/renderer-entry.test.ts`

Expected: FAIL because `src/main/renderer-entry.ts` does not exist.

- [ ] **Step 3: Implement renderer-entry resolution and loading**

Use `node:url` for valid file URLs and a Windows-drive fallback for Forge's malformed `file://D:\\...` form. Reject empty values and non-HTTP remote schemes.

```ts
export interface RendererLoadWindow {
  loadURL(url: string): Promise<void>;
  loadFile(filePath: string): Promise<void>;
}

export type RendererEntry =
  | { kind: 'url'; value: string }
  | { kind: 'file'; value: string };

export async function loadRendererEntry(window: RendererLoadWindow, entry: string): Promise<void> {
  const target = resolveRendererEntry(entry);
  if (target.kind === 'url') await window.loadURL(target.value);
  else await window.loadFile(target.value);
}
```

- [ ] **Step 4: Run the renderer-entry test and verify GREEN**

Run: `npx vitest run tests/renderer-entry.test.ts`

Expected: PASS.

- [ ] **Step 5: Write the startup-exit regression test**

Use a recording `ExitApplication` and logger. Assert that the error is logged and the only requested exit code is 1.

```ts
exitAfterStartupFailure(application, failure, logger);
expect(exitCodes).toEqual([1]);
expect(logged).toEqual(['FE Deployer startup failed', failure]);
```

- [ ] **Step 6: Run the startup-exit test and verify RED**

Run: `npx vitest run tests/startup-failure.test.ts`

Expected: FAIL because `src/main/startup-failure.ts` does not exist.

- [ ] **Step 7: Write and run startup-smoke tests**

Assert that only the exact `--smoke-test` argument enables smoke mode and that completion writes the fixed marker followed by a newline before requesting exit code 0.

```ts
expect(isStartupSmoke(['app.exe', '--smoke-test'])).toBe(true);
completeStartupSmoke(application, output);
expect(writes).toEqual(['FE_DEPLOYER_SMOKE_OK\n']);
expect(exitCodes).toEqual([0]);
```

Run: `npx vitest run tests/startup-smoke.test.ts`

Expected: FAIL because `src/main/startup-smoke.ts` does not exist.

- [ ] **Step 8: Implement startup smoke completion and wire all helpers into Electron**

Implement `exitAfterStartupFailure` with `application.exit(1)`. Implement `completeStartupSmoke` so it writes exactly `FE_DEPLOYER_SMOKE_OK\n` and then calls `application.exit(0)`. In `src/index.ts`, replace the direct `mainWindow.loadURL(MAIN_WINDOW_WEBPACK_ENTRY)` call with `loadRendererEntry(mainWindow, MAIN_WINDOW_WEBPACK_ENTRY)`. After that promise resolves, call `completeStartupSmoke` only when `isStartupSmoke(process.argv)` is true. Replace the catch block's `app.quit()` with `exitAfterStartupFailure(app, error)`.

- [ ] **Step 9: Run focused and static verification**

Run: `npx vitest run tests/renderer-entry.test.ts tests/startup-failure.test.ts tests/startup-smoke.test.ts`

Run: `npm run typecheck`

Expected: both commands PASS.

- [ ] **Step 10: Commit Task 1**

```bash
git add src/index.ts src/main/renderer-entry.ts src/main/startup-failure.ts src/main/startup-smoke.ts tests/renderer-entry.test.ts tests/startup-failure.test.ts tests/startup-smoke.test.ts
git commit -m "fix(startup): load packaged renderer from native path"
```

### Task 2: Add a real packaged executable smoke gate

**Files:**
- Create: `scripts/smoke-packaged-app.mjs`
- Create: `tests/packaged-smoke.test.ts`
- Modify: `package.json`

**Interfaces:**
- Produces CLI: `node scripts/smoke-packaged-app.mjs [--executable PATH] [--observe-ms N] [--argument VALUE ...]`.
- Produces npm script: `smoke:packaged`.
- Produces npm script: `package:verify`.
- Consumes default EXE: `out/fe-deployer-win32-x64/fe-deployer.exe`.

- [ ] **Step 1: Write CLI behavior tests against real child processes**

Run the smoke script as a subprocess with `process.execPath` as the target executable. One fixture exits immediately with code 0 but no marker and must fail. A second prints `FE_DEPLOYER_SMOKE_OK` and exits 0 and must pass. A third remains alive beyond a 500 ms timeout and must fail after the runner terminates that spawned tree. Supplying `--executable` disables automatic Electron arguments so these Node fixtures receive only repeated `--argument` values.

```ts
const earlyExit = spawnSync(process.execPath, [
  smokeScript,
  '--executable', process.execPath,
  '--timeout-ms', '500',
  '--argument', '-e',
  '--argument', 'process.exit(0)',
], { encoding: 'utf8', timeout: 10_000 });
expect(earlyExit.status).toBe(1);
expect(earlyExit.stderr).toContain('missing FE_DEPLOYER_SMOKE_OK');
```

- [ ] **Step 2: Run the smoke tests and verify RED**

Run: `npx vitest run tests/packaged-smoke.test.ts`

Expected: FAIL because the smoke script does not exist.

- [ ] **Step 3: Implement the smoke runner**

Parse the CLI without third-party dependencies. Validate Windows, executable existence, a positive timeout, and all repeated arguments. Create user data with `fs.mkdtemp(path.join(os.tmpdir(), 'fe-deployer-smoke-'))`. Spawn without a shell and capture bounded stdout/stderr. Success requires an exit code of 0 and the exact `FE_DEPLOYER_SMOKE_OK` marker before timeout. Any other exit or a missing marker fails. On timeout, terminate the exact tree with `taskkill /PID <pid> /T /F`, wait for exit, and fail. In `finally`, remove only the exact directory returned by `mkdtemp`.

The default Electron invocation adds:

```js
[
  `--user-data-dir=${temporaryUserDataDirectory}`,
  '--disable-gpu',
  '--smoke-test',
]
```

- [ ] **Step 4: Run the smoke tests and verify GREEN**

Run: `npx vitest run tests/packaged-smoke.test.ts`

Expected: PASS with no orphaned fixture process.

- [ ] **Step 5: Add package scripts**

Add these scripts without changing `publish`:

```json
"smoke:packaged": "node scripts/smoke-packaged-app.mjs",
"package:verify": "npm run package -- --platform=win32 --arch=x64 && npm run smoke:packaged"
```

- [ ] **Step 6: Package and run the real smoke gate**

Run: `npm run package:verify`

Expected: Forge packaging succeeds; the produced EXE loads the renderer, prints `FE_DEPLOYER_SMOKE_OK`, and exits 0. The old malformed renderer URL instead exits without the marker and fails this command.

- [ ] **Step 7: Commit Task 2**

```bash
git add package.json scripts/smoke-packaged-app.mjs tests/packaged-smoke.test.ts
git commit -m "test(package): verify the produced Windows executable"
```

### Task 3: Align the maintained Node toolchain and Vitest module format

**Files:**
- Modify: `.nvmrc`
- Modify: `package.json`
- Modify: `package-lock.json`
- Rename: `vitest.config.ts` to `vitest.config.mts`

**Interfaces:**
- Produces: exact local Node selection `24.19.0`.
- Produces: package engine range `>=24.0.0 <25`.
- Produces: Node type declarations on major 24.
- Preserves: `npm test`, `npm run typecheck`, `npm run lint:check`, and Forge commands.

- [ ] **Step 1: Record the warning and type mismatch on the starting baseline**

Run: `node --version`

Run: `npm test -- --reporter=verbose`

Expected before this task: Node reports `v20.19.4`; Vitest warns that ESM syntax is loaded from CommonJS `vitest.config.ts`; `@types/node` is major 26 while Electron 44 embeds Node 24.

- [ ] **Step 2: Update runtime declarations and lockfile**

Set `.nvmrc` to `24.19.0`. Add the following engine contract and align Node types:

```json
"engines": {
  "node": ">=24.0.0 <25",
  "npm": ">=10.0.0"
}
```

Run with Node 24 active: `npm install --save-dev @types/node@^24.0.0`

Expected: `package.json` and `package-lock.json` both record Node types major 24; installation finishes without a project engine mismatch.

- [ ] **Step 3: Rename the Vitest configuration to ESM**

Rename `vitest.config.ts` to `vitest.config.mts` without changing its behavior.

- [ ] **Step 4: Verify the maintained runtime**

Run: `node --version`

Run: `npm run typecheck`

Run: `npm run lint:check`

Run: `npm test -- --reporter=verbose`

Expected: Node reports `v24.19.0`; static checks pass; the Vitest CJS/ESM warning is absent. The previously recorded command-tree cancellation test may remain the sole failing behavior until G05, but no new test may fail.

- [ ] **Step 5: Commit Task 3**

```bash
git add .nvmrc package.json package-lock.json vitest.config.mts
git add -u vitest.config.ts
git commit -m "chore(toolchain): align builds with Node 24 LTS"
```

### Task 4: Enforce M1 on GitHub Actions

**Files:**
- Create: `.github/workflows/ci.yml`
- Modify: `package.json`

**Interfaces:**
- Produces npm script: `test:remote-shell`.
- Produces CI jobs: `windows-verify` and `remote-shell-contract`.
- Consumes: `package:verify`, `lint:check`, `typecheck`, and Vitest tests.

- [ ] **Step 1: Add the stable remote-shell test entry point**

Add:

```json
"test:remote-shell": "vitest run tests/path-and-remote.test.ts tests/remote-deploy-service.test.ts"
```

G09 will strengthen these suites so they execute every generated script through `sh -n`; the CI command name remains stable.

- [ ] **Step 2: Add least-privilege Windows and Ubuntu jobs**

Create `.github/workflows/ci.yml` with `permissions: contents: read`, `concurrency` cancellation per ref, and explicit timeouts. Both jobs use `actions/checkout@v4`, `actions/setup-node@v4` with Node `24.19.0` and npm cache, then `npm ci`.

`windows-verify` runs:

```yaml
- run: npm run lint:check
- run: npm run typecheck
- run: npm test
- run: npm run package:verify
```

`remote-shell-contract` uses `ubuntu-latest` and runs:

```yaml
- run: npm run test:remote-shell
```

- [ ] **Step 3: Validate commands locally**

Run: `npm run lint:check`

Run: `npm run typecheck`

Run: `npm run test:remote-shell`

Run: `npm run package:verify`

Expected: all M1-specific commands pass. If the full suite still contains only the pre-existing G05 cancellation failure, the Windows CI workflow may temporarily target all tests except that named case only on this branch; that exception must be removed in G05 before G00 can be lifted and must be documented in the workflow comment. Prefer fixing G05 immediately rather than introducing the exception.

- [ ] **Step 4: Inspect the workflow and repository diff**

Run: `git diff --check`

Run: `git status --short`

Expected: no whitespace errors, no generated `out/` files tracked, and only M1 files plus the approved spec/plan are changed.

- [ ] **Step 5: Commit Task 4**

```bash
git add .github/workflows/ci.yml package.json
git commit -m "ci: gate Windows packages with runtime smoke tests"
```

### Task 5: M1 final review

**Files:**
- Review: every file changed by Tasks 1-4.

**Interfaces:**
- Consumes: all M1 deliverables.
- Produces: review evidence used by G00 and the next milestone.

- [ ] **Step 1: Run M1 focused tests**

Run: `npx vitest run tests/renderer-entry.test.ts tests/startup-failure.test.ts tests/startup-smoke.test.ts tests/packaged-smoke.test.ts`

Expected: PASS.

- [ ] **Step 2: Run all release gates available at M1**

Run: `npm run lint:check`

Run: `npm run typecheck`

Run: `npm test`

Run: `npm run test:remote-shell`

Run: `npm run package:verify`

Expected: all pass after G05 is completed; before G05, the sole permitted known failure is the exact Windows npm command-tree cancellation test already recorded at baseline.

- [ ] **Step 3: Confirm repository integrity**

Run: `git diff --check`

Run: `git status --short`

Confirm that no packaged artifacts, temporary user-data directories, secrets, or unrelated user files are tracked.
