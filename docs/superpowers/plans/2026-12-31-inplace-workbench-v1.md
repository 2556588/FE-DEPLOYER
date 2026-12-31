# FE-Deployer 原地升级为前端工作台（v1）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **状态说明**：本计划是将此前独立仓库方案（[fe-workbench v1 计划](file:///D:/loongIn/project/fe-workbench/docs/superpowers/plans/2026-12-30-fe-workbench-v1.md)）重构为**直接在 `D:\loongIn\project\FE-Deployer` 原地改造**的精简方案，基于最新提交 `26fec5c`（分支 `codex/v1.1.0-hardening`）。

**Goal:** 在现有 `D:\loongIn\project\FE-Deployer` 仓库内原地演进为本地优先的前端开发工作台，保留 100% 既有发布/总览/任务队列/托盘/自动更新/39 份测试与 CI 流水线，新增 `Project` 项目中心、`DevServerManager`、端口管理、`Vault` 加密环境与凭证库、脱敏导出包、`Ctrl+K` 命令面板及可插拔模块注册表。

**Architecture:** 复用现有 Electron 44 + Forge Webpack + Fuses + Squirrel + React 18 + TS 5.9 + Zod 4 + Vitest 4 + `guardedHandle` 架构；扩展现有 `AppSettingsService`、`TrayService`、`window.feDeployer` 与 `src/index.css` Token 体系（加 `[data-theme="dark"]` 与 `lucide-react`；可选 Tailwind `preflight: false` 避免破坏现有 2,627 行样式）；不新建第二套 `userData` 或更新源，直接复用现有 `%APPDATA%\fe-deployer\` 数据与已保存 DPAPI 凭据。

**Tech Stack:** 沿用 `FE-Deployer` 全部依赖，仅新增 `lucide-react`（以及按需新增 `tailwindcss` + `postcss` + `autoprefixer` + `postcss-loader`，`preflight: false`）。

**Spec 参考:** [2026-12-30-fe-workbench-design.md](file:///D:/loongIn/project/fe-workbench/docs/superpowers/specs/2026-12-30-fe-workbench-design.md)（其中「新建独立仓库」与「`FeDeployerImportService` 跨应用导入」两项被本原地改造方案取代，其余安全与数据模型决策完全保留。）

## 与「新建独立仓库」方案的关键差异（为什么省了一大半工作）

| 维度 | 原方案（新建 `fe-workbench`） | 原地改造（`D:\loongIn\project\FE-Deployer`） |
| :--- | :--- | :--- |
| 脚手架 / Fuses / CI / 自动更新 | 全部重搭并重配独立更新源 | **零成本直接复用**（`forge.config.ts`、`ci.yml`、`release.yml`、`2556588/FE-DEPLOYER`） |
| 系统托盘常驻 | 新建 `TrayManager` | **直接扩展现有 `TrayService`**（`26fec5c` 已实现托盘常驻、开机自启与红点角标） |
| 发布总览 & 全局任务面板 | 从头迁入/补齐 | **已内置**（`DashboardService`、`OverviewView`、`TaskQueueService`） |
| 存量配置与 SSH 凭据 | 跨应用导入且必须清空全部 SSH 凭据 | **原地无缝保留**，DPAPI 凭据无需重输，也**不再需要 `FeDeployerImportService`** |
| 现有 39 份测试 | 迁入改路径 | **原地继续全绿**，仅新增功能测试与小幅增量断言 |
| 唯一取舍 | 原仓库保持纯发布工具 | `FE-Deployer` 升级为综合工作台（纯发布用户可保留 `v1.1.0` tag 或关闭非发布模块） |

## Global Constraints

- 分支基线：在 `D:\loongIn\project\FE-Deployer` 新建开发分支（建议基于 `codex/v1.1.0-hardening` 的 `26fec5c` 拉出 `feat/workbench-v1`），不破坏已有 `v1.1.0` 发布标签与历史。
- 安全基线：维持 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、严格 `script-src 'self'` CSP、`devtool: 'source-map'`、6 项 Electron Fuses、`guardedHandle` + Zod IPC、`shell: false` 与 Windows `.cmd`/`.bat` 转义。
- **向后兼容**：`window.feDeployer` 现有方法签名一律保留（仅追加新命名空间）；`app-settings.json` 缺失新字段时回退安全默认值；`configs/*.fe-deploy.json` `schemaVersion: 2` 保持原格式不变。
- 凭据与导出安全：`devCommands[].env` 值与 `VaultEntry` 敏感字段全部经现有 `ElectronSecretStorage`（`safeStorage`）加密，`Public*` 类型绝不出明文/密文；导出包默认剥离全部凭据、`env` 值（仅留键名）、个人路径以及 `host`/`port`/`username`/`remotePath`/`healthCheck.url`/`downloadUrl`/`remoteRestartCommand`；所有 JSON 写入走原子写 + `.corrupt-<ts>.bak` 备份。
- 零个人硬编码：示例路径、域名、账号、服务器地址严禁写入源码或测试。

## Review Focus

1. **破坏现有发布/总览/托盘/任务面板回归** — 必须保持现有 39 份测试与 `OverviewView` / `TaskQueueService` / 暗黑模式切换下的可读性全部通过（pinned in Task 1, Task 6, Task 7, Task 9）。
2. **损坏或高版本 `projects.json` / `vault.json` 启动容错** — 读取失败或 `schemaVersion > 1` 时不得崩溃或静默覆盖；仅在用户显式 `overwriteCorrupt: true` 保存时先备份 `.corrupt-<ts>.bak`（pinned in Task 2 & Task 4）。
3. **Windows Monorepo 父子目录冲突判定** — 大小写不敏感路径匹配（`d:\repo` vs `D:\repo\apps\web`），必须排除兄弟前缀误判（`D:\repo` vs `D:\repo-other`）（pinned in Task 3）。
4. **导出包嵌套敏感字段泄漏** — `environments[].server.host`、`install.env`/`build.env` 值、`devCommands[].env` 值、`healthCheck.url`、`downloadUrl`、`remoteRestartCommand`、`cwdScope: 'custom'` 在 `includeServerInfo: false` 时必须完全剔除（pinned in Task 5）。
5. **剪贴板自动清空误删用户新复制内容** — 30 秒倒计时触发时，只有当前剪贴板文本仍等于当初复制的密钥时才清空（pinned in Task 4）。

---

## File Structure（相对于 `D:\loongIn\project\FE-Deployer`）

- **新增**：
  - `src/main/platform/platform-adapter.ts`、`src/main/platform/win32-adapter.ts`
  - `src/main/hotkey-manager.ts`
  - `src/shared/project-types.ts`、`src/shared/vault-types.ts`、`src/shared/bundle-types.ts`、`src/shared/module-types.ts`
  - `src/main/services/project-registry.ts`、`src/main/services/project-scanner.ts`、`src/main/services/dev-server-manager.ts`、`src/main/services/vault-service.ts`、`src/main/services/clipboard-guard.ts`、`src/main/services/bundle-service.ts`
  - `src/main/ipc/project-handlers.ts`、`src/main/ipc/vault-handlers.ts`、`src/main/ipc/bundle-handlers.ts`、`src/main/ipc/workbench-schemas.ts`
  - `src/renderer/module-registry.ts`、`src/renderer/hooks/useTheme.ts`、`src/renderer/components/CommandPalette.tsx`、`src/renderer/components/BundleModal.tsx`、`src/renderer/components/DeployConflictModal.tsx`
  - `src/renderer/modules/projects/*`、`src/renderer/modules/vault/*`
- **增量修改**：
  - `package.json`（仅增 `lucide-react`，及可选 Tailwind `preflight: false`）
  - `src/main/services/command-runner.ts`、`src/main/services/config-registry.ts`、`src/main/services/branch-monitor-service.ts`、`src/main/services/app-settings.ts`、`src/main/services/tray-service.ts`
  - `src/shared/update-types.ts`、`src/shared/ipc-types.ts`、`src/main/ipc/handlers.ts`、`src/main/ipc/schemas.ts`、`src/preload.ts`、`src/index.ts`
  - `src/index.css`、`src/renderer/App.tsx`、`src/renderer/components/AppSettingsModal.tsx`、`src/renderer/global.d.ts`

---

### Task 1: `PlatformAdapter` / `Win32Adapter`、`CommandRunner` 导出与 `AppSettings` 扩展

**Files:**
- Create: `src/main/platform/platform-adapter.ts`, `src/main/platform/win32-adapter.ts`, `src/shared/module-types.ts`
- Modify: `src/main/services/command-runner.ts`, `src/shared/update-types.ts`, `src/main/services/app-settings.ts`
- Test: `tests/win32-adapter.test.ts`, modify `tests/app-settings.test.ts`, `tests/update-service.test.ts`

**Interfaces:**
- Produces (`src/main/platform/platform-adapter.ts`): `ListeningPortInfo`, `LauncherId` (`'vscode' | 'cursor' | 'webstorm' | 'windowsTerminal' | 'powershell' | 'explorer'`), `LauncherInfo`, `PlatformAdapter` (`listListeningPorts`, `killProcessTree`, `detectLaunchers`, `openInLauncher`, `openCommandInTerminal`, `openExternalUrl`).
- Produces (`src/main/services/command-runner.ts`): 导出既有 `resolveSpawnInvocation` 与 `terminateProcessTree` 供 `DevServerManager` 复用（不改变任何现有行为）。
- Extends (`src/shared/update-types.ts` `AppSettings`): 在既有 `updateFeedUrl`、`autoCheckUpdates`、`closeToTray`、`launchAtLogin` 基础上新增可选带默认值的字段：`theme` (`'system' | 'light' | 'dark'`, 默认 `'system'`)、`globalHotkey?: string`、`clipboardClearSeconds: number` (默认 `30`，`0` 关闭)、`scanRoots: string[]` (默认 `[]`)、`preferredTerminal: 'windowsTerminal' | 'powershell'` (默认 `'windowsTerminal'`)、`customLauncherPaths: Partial<Record<LauncherId, string>>`、`enabledModules: Record<string, boolean>` (默认 `{}`，缺省视为开启)。

- [ ] **Step 1: 从 `26fec5c` 拉出分支 `feat/workbench-v1`，安装 `lucide-react`**
  - Run: `git checkout -b feat/workbench-v1 && npm install lucide-react`
- [ ] **Step 2: 编写失败测试 `tests/win32-adapter.test.ts` 并扩展 `tests/app-settings.test.ts`**
  - 测试 `parseNetstatOutput`（IPv4/IPv6 `LISTENING`，去重，忽略 `TIME_WAIT`/`ESTABLISHED`）、`parseTasklistCsv`、`isSafeExternalUrl`（拒绝 `file://`/`javascript:`）、`openCommandInTerminal`（拒绝不存在 `cwd`，外层 `shell: false`、可见终端、PowerShell 单引号转义）。
  - 测试 `AppSettingsService` 读取旧版 4 字段 JSON 时自动补齐新字段默认值，非法 `clipboardClearSeconds < 0` 抛错。
- [ ] **Step 3: 运行 `npx vitest run tests/win32-adapter.test.ts tests/app-settings.test.ts` 确认失败**
- [ ] **Step 4: 实现 `platform-adapter.ts`、`win32-adapter.ts`、`module-types.ts`，并增量修改 `command-runner.ts`、`update-types.ts`、`app-settings.ts`**
- [ ] **Step 5: 运行测试 + typecheck 并提交**
  - Run: `npx vitest run tests/win32-adapter.test.ts tests/app-settings.test.ts tests/update-service.test.ts tests/command-runner.test.ts && npm run typecheck`
  - Commit: `git add . && git commit -m "feat(workbench): add platform adapter and extend app settings"`

---

### Task 2: `ProjectRegistry`、`ProjectScanner` 与 `ConfigRegistry` 0 配置/待补全适配

**Files:**
- Create: `src/shared/project-types.ts`, `src/main/services/project-registry.ts`, `src/main/services/project-scanner.ts`
- Modify: `src/main/services/config-registry.ts`
- Test: `tests/project-registry.test.ts`, `tests/project-scanner.test.ts`, modify `tests/config-registry.test.ts`

**Interfaces:**
- Produces (`src/shared/project-types.ts`): `StoredDevCommandPreset`（含 `encryptedEnv?: Record<string, string>`）、`PublicDevCommandPreset`（仅 `envKeys: string[]`）、`StoredProjectRecord`（`directory` 允许 `''` 表示导入后待绑定）、`PublicProjectRecord`（含 `pendingDirectory: boolean`）、`ScanCandidate`。
- Produces (`src/main/services/project-registry.ts`): `list()`, `get(id)`, `save(input, envUpdates?, options?)`, `delete(id)`（绝不删除磁盘仓库）, `unlinkDeployConfig(configId)`, `findByDirectory(dir)`, `revealEnv(projectId, presetId)`, `discoverScripts(directory)`, `suggestFromDeployConfigs(summaries: ConfigSummary[])`（**代替原跨应用导入器**：一键把现有 `FE-Deployer` 配置的 `project.directory` 汇总建议纳管为 `ProjectRecord`，保留原发布配置与 DPAPI 凭据不动）。
- Modifies (`src/main/services/config-registry.ts`):
  - `delete(id)` 放宽为允许删到 0 个发布配置。
  - `ConfigSummary` 新增可选 `pendingCredential?: boolean` 与 `incompleteFields?: string[]`（缺失 `project.directory` / `server.host` / `server.username` / `server.remotePath` 时报告，并在触发发布前拦截）。

- [ ] **Step 1: 编写失败测试 `tests/project-registry.test.ts`、`tests/project-scanner.test.ts` 并更新 `tests/config-registry.test.ts`**
  - 断言 `env` 值加密落盘且 `PublicProjectRecord` 仅返回 `envKeys`。
  - **Review Focus #2**: 损坏或 `schemaVersion > 1` 的 `projects.json` 读取不覆盖，仅 `overwriteCorrupt: true` 保存时生成 `.corrupt-<ts>.bak`。
  - 断言 `scanProjectRoots` 深度=2、跳过 `node_modules`/`.git`/`dist`/`build`/`.next`/`out`、Windows 大小写不敏感去重。
  - 断言 `suggestFromDeployConfigs` 按目录合并多条配置并自动发现 `package.json` `scripts`。
  - 断言 `ConfigRegistry.delete` 删除最后一个配置返回成功且 `list()` 为 `[]`；缺项配置上报 `incompleteFields`。
- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx vitest run tests/project-registry.test.ts tests/project-scanner.test.ts tests/config-registry.test.ts`
- [ ] **Step 3: 实现 `project-types.ts`、`project-registry.ts`、`project-scanner.ts` 并最小修改 `config-registry.ts`**
- [ ] **Step 4: 运行测试 + `npm run verify:config-schema` + typecheck 并提交**
  - Commit: `git add . && git commit -m "feat(projects): add ProjectRegistry, scanner, and 0-config registry support"`

---

### Task 3: `DevServerManager` 与 `BranchMonitorService.canAutoDeploy` 拆分

**Files:**
- Create: `src/main/services/dev-server-manager.ts`
- Modify: `src/main/services/branch-monitor-service.ts`
- Test: `tests/dev-server-manager.test.ts`, modify `tests/branch-monitor-service.test.ts`

**Interfaces:**
- Consumes: `resolveSpawnInvocation`, `terminateProcessTree` (`command-runner.ts`), `ProjectRegistry.revealEnv`.
- Produces (`src/main/services/dev-server-manager.ts`): `DevServerInstance`, `isSameOrNestedDirectory(a, b, platform?)`, `class DevServerManager`（`start`, `stop`, `restart`, `stopForDirectory`, `stopAll`, `list`, `getLogs`, `findConflictsForDirectory`, `hasRunningForDirectory`, `onUpdate`, `onLog`）。
- Modifies (`src/main/services/branch-monitor-service.ts`): `BranchMonitorServiceOptions` 新增可选 `canAutoDeploy?: (config: StoredDeployConfig) => boolean`；返回 `false` 时保留 `fetch` 与 `updateAvailable` 通知，仅暂缓 `autoDeploy`（不记为 `skippedBusy`）。

- [ ] **Step 1: 编写失败测试 `tests/dev-server-manager.test.ts` 并扩展 `tests/branch-monitor-service.test.ts`**
  - **Review Focus #3**: `isSameOrNestedDirectory('d:\\repo', 'D:\\repo\\apps\\web', 'win32') === true`；`isSameOrNestedDirectory('D:\\repo', 'D:\\repo-other', 'win32') === false`。
  - 验证同项目并行运行 2 个 preset 不占用 `defaultResourceLockService`。
  - 验证日志缓冲上限 `200_000` bytes / `2000` 行；从带 ANSI 转义的输出提取 `detectedUrl`/`detectedPort`。
  - 验证 `stopForDirectory` 等待进程树退出；`stopAll` 清理全部活跃进程。
  - 验证 `BranchMonitorService` 在 `isProjectBusy=false` 且 `canAutoDeploy=false` 时仍 emit `updateAvailable` 且不调用 `deploy()`。
- [ ] **Step 2: 运行测试确认失败**
  - Run: `npx vitest run tests/dev-server-manager.test.ts tests/branch-monitor-service.test.ts`
- [ ] **Step 3: 实现 `dev-server-manager.ts` 并最小修改 `branch-monitor-service.ts`**
- [ ] **Step 4: 运行测试 + typecheck 并提交**
  - Commit: `git add . && git commit -m "feat(devserver): add DevServerManager and split BranchMonitor canAutoDeploy"`

---

### Task 4: `VaultService` 与 `ClipboardGuard`

**Files:**
- Create: `src/shared/vault-types.ts`, `src/main/services/vault-service.ts`, `src/main/services/clipboard-guard.ts`
- Test: `tests/vault-service.test.ts`, `tests/clipboard-guard.test.ts`

**Interfaces:**
- Produces: `StoredVaultEntry` / `PublicVaultEntry`（`link`、`credential`、`command` 结构化 `{ program, args, cwdScope, customCwd? }`、`snippet`）；`class VaultService`（`list`, `save`, `delete`, `revealSecret`, `unlinkProject` 将孤儿项目条目安全迁移至 `scope: 'global'`）；`class ClipboardGuard`（`copySecret(text, clearAfterSeconds)`, `cancel()`）。

- [ ] **Step 1: 编写失败测试 `tests/vault-service.test.ts`、`tests/clipboard-guard.test.ts`**
  - 校验 `link` 拒绝 `file://`/`javascript:`；`credential` 密文落盘且列表不泄密；`command` 拒绝空 `program`。
  - **Review Focus #2**: 损坏/高版本 `vault.json` 不覆盖，仅 `overwriteCorrupt: true` 时备份 `.corrupt-<ts>.bak`。
  - **Review Focus #5**: `ClipboardGuard` 在 30s 内剪贴板未变时清空；若用户已复制其他文本则保留不动；`clearAfterSeconds === 0` 不设定时器。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现 `vault-types.ts`、`vault-service.ts`、`clipboard-guard.ts`**
- [ ] **Step 4: 运行测试 + typecheck 并提交**
  - Commit: `git add . && git commit -m "feat(vault): add encrypted VaultService and ClipboardGuard"`

---

### Task 5: `BundleService`（可分享脱敏导出/导入）

**Files:**
- Create: `src/shared/bundle-types.ts`, `src/main/services/bundle-service.ts`
- Test: `tests/bundle-service.test.ts`

**Interfaces:**
- Produces: `BundlePayload`、`BundleExportOptions`（`scope: 'all' | 'projects'`, `projectIds?`, `includeServerInfo` 默认 `false`）、`BundleImportOptions`（`conflictStrategy: 'skip' | 'duplicate'`）；`class BundleService`（`previewExport`, `exportBundle`, `previewImport`, `importBundle`）。

- [ ] **Step 1: 编写失败测试 `tests/bundle-service.test.ts`**
  - **Review Focus #4**: `includeServerInfo: false` 时，用白名单序列化并断言整个 JSON 字符串不含任何密钥、`encrypted*`、`env` 值（保留键名）、`project.directory`、`customCwd`、顶层及 `environments[]` 的 `host`/`username`/`remotePath`/`hostFingerprint`/`healthCheck.url`/`downloadUrl`/`remoteRestartCommand`。
  - `includeServerInfo: true` 保留非敏感服务器信息，但仍剥离所有密钥、`env` 值、`hostFingerprint`、`project.directory`、`customCwd`。
  - `scope: 'projects'` 仅导出选中项目及其关联配置/Vault 条目。
  - `conflictStrategy: 'duplicate'` 导入时重映射 `projectId` 与 `deployConfigIds` 且将缺项置为待补全状态，绝不覆盖现有数据。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现 `bundle-types.ts` 与 `bundle-service.ts`（严格字段白名单，禁止 `clone + delete`）**
- [ ] **Step 4: 运行测试 + typecheck 并提交**
  - Commit: `git add . && git commit -m "feat(bundle): add allowlist BundleService for sanitized export and import"`

---

### Task 6: IPC 扩展、`TrayService` 增强、`HotkeyManager` 与主进程接线

**Files:**
- Create: `src/main/hotkey-manager.ts`, `src/main/ipc/workbench-schemas.ts`, `src/main/ipc/project-handlers.ts`, `src/main/ipc/vault-handlers.ts`, `src/main/ipc/bundle-handlers.ts`
- Modify: `src/main/services/tray-service.ts`, `src/main/ipc/handlers.ts`, `src/main/ipc/schemas.ts`, `src/shared/ipc-types.ts`, `src/preload.ts`, `src/index.ts`
- Test: `tests/hotkey-manager.test.ts`, modify `tests/tray-service.test.ts`, `tests/ipc-handlers.test.ts`, `tests/ipc-schemas.test.ts`, `tests/ipc-sender.test.ts`

**Interfaces:**
- 保留 `window.feDeployer` 既有全部方法，新增命名空间：`projects`、`devServer`、`ports`、`vault`、`bundle`、`workbench`（`openPalette` 事件、快捷键状态、启动器列表）。
- `deploy:start` 收到发布请求时先检查 `devServerManager.findConflictsForDirectory(dir)`（以及 `incompleteFields` 拦截）：托管服务运行且未传 `forceIgnoreDevServer` / `stopConflictingDevServers` 时返回 `{ status: 'conflict', conflicts }`；选择 `stopConflictingDevServers: true` 时等待 `stopForDirectory` 结束后再锁资源发布。
- `vault:run-command` Schema 强制 `confirmed: z.literal(true)`；`config:delete` 联动 `projectRegistry.unlinkDeployConfig(id)`；`projects:delete` 联动 `vaultService.unlinkProject(id)`。
- `TrayService` 新增 `updateStatus({ runningServers, pendingUpdates })` 刷新 tooltip 与菜单（新增「停止全部托管服务」），不破坏既有 `create`/`setAlert`/`destroy` 接口；`index.ts` 退出前若仍有发布任务或托管服务则弹窗确认。
- `HotkeyManager` 封装 `globalShortcut.register`，冲突时返回 `{ registered: false, error }` 不崩启动。

- [ ] **Step 1: 编写失败测试 `tests/hotkey-manager.test.ts` 并扩展 `tray-service` / `ipc-handlers` / `ipc-schemas` 测试**
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现 `HotkeyManager`、新 IPC handlers，扩展 `TrayService`、`handlers.ts`、`preload.ts`、`index.ts`（`BranchMonitorService.canAutoDeploy` 接 `!devServerManager.hasRunningForDirectory(...)`）**
- [ ] **Step 4: 运行相关测试 + typecheck 并提交**
  - Commit: `git add . && git commit -m "feat(ipc): wire workbench IPC, tray status, hotkey manager, and deploy conflict gate"`

---

### Task 7: 壳层升级、模块注册表、暗黑主题、`Ctrl+K` 命令面板与设置/导出弹窗

**Files:**
- Create: `src/renderer/module-registry.ts`, `src/renderer/hooks/useTheme.ts`, `src/renderer/components/CommandPalette.tsx`, `src/renderer/components/BundleModal.tsx`, `src/renderer/components/DeployConflictModal.tsx`
- Modify: `src/index.css`, `src/renderer/App.tsx`, `src/renderer/components/AppSettingsModal.tsx`, `src/renderer/global.d.ts`
- Test: `tests/module-registry.test.ts`, `tests/command-palette.test.tsx`, modify `tests/renderer-app.test.tsx`, `tests/renderer-state.test.tsx`

**设计要点：**
- **保留现有 `src/index.css` 全部 2,627 行样式与视觉质感**，在其 Token 区新增 `[data-theme="dark"]` 变量表与左侧窄导航栏壳层样式，搭配 `lucide-react` 图标——避免大规模重写 `App.tsx` 导致回归。
- 将现有发布界面 + `OverviewView` 注册为 `deploy` 模块；顶部保留任务队列按钮、主题切换与 `Ctrl+K` 触发入口；0 个发布配置时展示引导空态（「新建配置」/「导入导出包」）；检测到 `incompleteFields` / `pendingCredential` 显示徽章并拦截发布；收到 `{ status: 'conflict' }` 弹出 `DeployConflictModal`（「先停止再发布（推荐）/ 强制继续 / 取消」）。
- `AppSettingsModal` 增量增加：主题（跟随系统/浅色/深色）、全局快捷键、剪贴板自动清空秒数、扫描根目录、外部启动器自定义路径、模块开关（`enabledModules`）及脱敏导出/导入入口。

- [ ] **Step 1: 编写 `tests/module-registry.test.ts`、`tests/command-palette.test.tsx` 并扩展 `renderer-app.test.tsx` / `renderer-state.test.tsx`**
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现模块注册表、`useTheme`、`CommandPalette`、`BundleModal`、`DeployConflictModal` 与 `App.tsx` 壳层集成**
- [ ] **Step 4: 运行测试 + typecheck 并提交**
  - Commit: `git add . && git commit -m "feat(ui): add workbench shell, dark theme tokens, module registry, and command palette"`

---

### Task 8: `projects` 与 `vault` 模块界面

**Files:**
- Create: `src/renderer/modules/projects/index.tsx`, `src/renderer/modules/projects/ProjectsView.tsx`, `src/renderer/modules/projects/ProjectDetail.tsx`, `src/renderer/modules/projects/ScanProjectsModal.tsx`, `src/renderer/modules/projects/DevCommandEditor.tsx`, `src/renderer/modules/projects/LogDrawer.tsx`, `src/renderer/modules/projects/PortsPanel.tsx`, `src/renderer/modules/vault/index.tsx`, `src/renderer/modules/vault/VaultView.tsx`, `src/renderer/modules/vault/VaultEntryModal.tsx`, `src/renderer/modules/vault/CommandConfirmModal.tsx`
- Modify: `src/renderer/module-registry.ts`
- Test: `tests/projects-view.test.tsx`, `tests/vault-view.test.tsx`

- [ ] **Step 1: 编写失败测试 `tests/projects-view.test.tsx` 与 `tests/vault-view.test.tsx`**
  - `projects-view`: 展示 Git 分支/脏状态徽章、「从现有发布配置一键生成项目」入口、`pendingDirectory` 重绑、Dev Server 启停与日志抽屉（剥离 ANSI）、外部端口占用确认杀进程树。
  - `vault-view`: 凭证默认打码（点击复制或临时显示才调用 `revealSecret`）、结构化命令确认预览弹窗（`scope: 'global' && cwdScope: 'project'` 时先选项目）。
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现 `projects` 与 `vault` 模块并注册到 `module-registry.ts`（项目详情页内嵌关联发布配置与 Vault 条目，支持一键跳转到 `deploy` 模块对应配置）**
- [ ] **Step 4: 运行测试 + typecheck 并提交**
  - Commit: `git add . && git commit -m "feat(ui): add projects and vault workbench modules"`

---

### Task 9: 全量门禁、打包冒烟与发布准备

**Files:**
- Modify: `README.md`, `CHANGELOG.md`（记录原地升级为前端开发工作台的功能与 `v1.1.0` 纯发布回退说明）
- Test: `tests/packaged-smoke.test.ts`（及全部既有 39 份 + 新增 12 份测试）

- [ ] **Step 1: 执行静态门禁**
  - Run: `npm run verify:static`
  - Expected: ESLint 0 errors, `tsc` + `tsconfig.scripts.json` 0 errors, config schema valid, 全部 Vitest 测试（既有 39 + 新增 12）PASS, remote-shell 契约 PASS, `git diff --check` clean。
- [ ] **Step 2: 执行打包与真实 `.exe` 冒烟**
  - Run: `npm run package:verify`
  - Expected: Forge `win32/x64` 打包成功且真实 EXE `--smoke-test` 通过。
- [ ] **Step 3: 构建 Squirrel 安装包并提交**
  - Run: `npm run make`
  - Expected: 生成 `out/make/squirrel.windows/x64/`（`RELEASES`、`Setup.exe`、`.nupkg`）。
  - Commit: `git add README.md CHANGELOG.md && git commit -m "docs: document workbench v1 upgrade and release notes"`
  - *(注：推送 tag / 发布 GitHub Release 仍为独立显式操作，确认版本号升至 `2.0.0` 或 `1.2.0` 后再由用户决定。)*
