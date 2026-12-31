# FE-Deployer 项目长期笔记

## 架构约束（重要）
- `src/shared/config-schema.ts` 会被 `scripts/verify-config-schema.mjs` 以原生 ESM（--experimental-strip-types）加载：**不能引入除 zod 之外的运行时 import**（相对路径无扩展名会 ERR_MODULE_NOT_FOUND）。需要 errors/types 运行时依赖的共享辅助函数放 `src/shared/deploy-environments.ts` 这类独立模块；类型-only import 不受影响。
- `schemas/fe-deploy.schema.json` 由 zod schema 生成（z.toJSONSchema draft-07），改动 `deployConfigSchema` 后必须重新生成保持 parity（verify:static 会校验）。
- 可选字段新增不需要 bump schemaVersion（zod passthrough）；跨字段校验在 `validateEnvironmentDefinitions`（保存时）和 `validateConfig`（发布时）做。

## 多环境模型（2026-12-12 落地）
- 顶层 server/deployment/source = 默认环境；`environments[]` 为附加环境，server 为完整副本，source/deployment 用 overrides 部分覆盖；策略(strategy) 不支持按环境覆盖。
- 凭据按环境独立：encryptedPassword 在各环境 server.authentication 内；IPC editableToStored 环境感知（选中环境接收本次输入凭据）。
- 远端隔离靠 remotePath 不同（current 指针/锁/releases 均按 remotePath 推导的控制目录），host+port+remotePath 完全相同会被保存校验拒绝。

## 发布排除文件（2026-12-12 落地）
- `project.excludeFiles`：tar filter + Next.js public cp filter + directorySize 排除；replace/atomic 在远端 prepare 脚本从旧 target 复制回来（FE_DEPLOYER_PRESERVE_MISSING 提示）。

## 磁盘预检与发布历史（2026-12-15 落地）
- 磁盘预检：preflight 脚本内 `df -Pk`（exit 78 + `FE_DEPLOYER_DISK_INSUFFICIENT` 标记），需求 = (包 + 解压体积)×1.1，df 缺失 fail-open；releaseReused 脚本内跳过。无新配置字段。
- 本地发布历史：`DeploymentResult`/`DeploymentHistoryRecord` 有可选 `configId`/`configName`；渲染层弹窗组件 `HistoryModal.tsx`（自包含，不复用 App 内部 Icon/trapModalTab），入口按钮在底部执行栏「发布历史」。
- 渲染层弹窗约定：全部内联/独立组件 + `trapModalTab` 焦点圈定 + backdrop/Escape 关闭；测试放 renderer-state.test.tsx（installApi mock 含 history.list）。

## 应用自动更新（2026-12-15 落地）
- 用 Electron 内置 autoUpdater + Squirrel RELEASES（不引入 electron-updater：它不支持 Squirrel.Windows）；feed = GitHub Releases `/latest/download`，仓库 github.com/2556588/FE-DEPLOYER 已公开。
- 应用设置与项目发布配置分离：`app-settings.json` 在 userData 根；UpdateService 注入 AutoUpdaterLike，仅 packaged+win32+Update.exe 存在时启用；发布中拒绝 quitAndInstall。
- 维护者发版：bump package.json version → npm run make → 上传 RELEASES + full.nupkg 到 GitHub Release 附件（名字保持原样）。

## 发布环境多选（2026-12-15 落地）
- `DeployRequest.environmentIds`（目标列表）+ `releaseNotesByEnvironment`（各环境说明）；`environmentId` = 凭据归属环境。deploy:start 串行循环（资源锁不支持并发），失败继续、聚合返回 `DeployStartResult.environmentResults`；单环境路径行为不变。
- 执行栏多选弹层 `.env-picker`；至少一个目标、最后一个不可取消；各环境说明/凭据用各自已保存内容（当前输入凭据只归属编辑中环境）。

## 监听多环境与系统通知（2026-12-24 落地）
- `branchMonitor.environmentIds?: string[]`（可选，不 bump schemaVersion）：监听发布目标环境，缺省/空回退 `['default']`；仅与共享目标分支一致的环境可勾选（覆盖不同分支的环境禁用）；`normalizeAndValidateBranchMonitor` 在 registry.save 时清理不存在 id，监听开启时拒绝空/不可监听目标并列出名称。
- BranchMonitorService：所选环境按配置顺序串行发布（`deploy` 请求 `{config,environmentIds,releaseNotes}`，index.ts 用 executeBatch 共享构建、失败继续聚合）；任一环境生效 requireDeployConfirm → 整体确认弹窗且 autoDeploy 降级为提示；检查点仅在全部环境成功后前移；资源锁 `resource-busy` 记 `skippedBusy` 保留待发布下轮重试；历史记录带可选 `commits`（最多 20 条，commitCount 保留总数）。
- 并发加固：saveState Promise 队列 + randomUUID 临时文件；checkAll 重入锁；getStatus 过滤 ignoredPromptCommit===pendingCommit。
- 通知：`BranchMonitorNotifier` + `buildMonitorNotificationContent`（纯函数）；updateAvailable 不论前后台弹、按新 pending 提交只弹一次、点击发 `branch-monitor:navigate` 定位配置（脏编辑不切配置只置顶弹窗）；监听自动/确认发布结果仅失焦时弹，失败同 config+pending 去重；通知文案 180 字截断、win32 timeoutType never。
- 渲染层：监听卡片内环境多选框（可见文案「发布到：环境名」，input aria-label「监听目标环境：环境名」避免与发布执行栏环境选择器标签冲突）；历史记录在消息行下显示短 sha+主题；`onCheck` 收到 publishSuccess 时清理待处理更新弹窗。
- 对比基准（2026-12-24 调整）：只认完整 40 位 commit SHA（统一小写）；`GitService.getCommitSummaries` 改 `%H` 返回完整 SHA（历史记录存完整 sha，UI 显示前 7 位）；非完整远端 SHA 判 invalidTarget，旧短 hash 检查点自动重置基线；发布成功后检查点优先取部署结果各环境回报的实际提交 SHA（`BranchMonitorDeployOutcome.environments[].commit`，全部目标成功且一致时），否则回退待发布提交；默认发布说明仍用 7 位短 sha。
- 提示与任务栏（2026-12-24）：IPC `branch-monitor:check` 传 `{manual:true}`，手动检查对已「稍后」的同一待发布提交解除忽略并重新提示（不重复系统通知）；渲染层 onCheck `updateAvailable` 用 `getStatus` 补齐/同步待更新弹窗，手动检查后将该配置弹窗置顶。`TaskbarUpdateIndicator`：win32 `setOverlayIcon` 红色角标（内嵌 16x16 PNG data URL）+ 未聚焦 `flashFrame(true)`，聚焦只停闪烁保留角标；主进程按 `getStatus` 队列刷新（onNotify/onCheck/resolve/save/delete/启动），无可见待更新时清空。

## 门禁与发版（2026-12-28 落地，v1.1.0）
- lint 覆盖 `.ts/.tsx/.mjs`；typecheck = `tsc --noEmit` + `tsc -p tsconfig.scripts.json`（检查 `scripts/*.mjs`，allowJs/checkJs/NodeNext/allowImportingTsExtensions）；forge/webpack/vitest 配置纳入 tsconfig.json include。
- `npm run test:coverage` 仅采集报告（`@vitest/coverage-v8`），不设阈值。
- `tests/ipc-handlers.test.ts` 是 IPC 集成测试：mock electron 捕获 `ipcMain.handle`，覆盖全部通道注册、非法参数 `ipc-invalid-input`、不可信 sender `ipc-untrusted-sender`、损坏配置保存保护；用伪造 IpcMainInvokeEvent（sender id 需命中 BrowserWindow mock、URL=rendererEntry）。
- 发版：`.github/workflows/release.yml` 由 `v*` tag 或 workflow_dispatch 触发的 Windows 任务，跑 verify:static → package:verify → make，校验 tag 与 package.json 版本一致后 `gh release create --draft` 上传三附件（已存在则 upload --clobber）；签名留手动。
- 本地若 `out/` 旧产物被外部占用导致 package:verify 覆盖失败，可临时给 forge.config 加 `outDir` 验证后还原（不改提交内容）。

- 远端监听检查点（2026-12-29）：`BranchMonitorService.recordManualDeployment(configId, perEnvResults)` 由 `deploy:start` 手动发布成功后调用；仅全部监听目标 env success 且 commit 完整一致时前移 checkpoint/清 pending+ignored 并追加 publishSuccess 检查记录；失败/rolledBack/缺 env/不一致不动。回滚（deploy:remote-rollback）不回退 checkpoint（防 autoDeploy 推回），失败/自动回滚不推进；force-push 删掉 checkpoint 提交仍走 diverged/invalidTarget。

## 用户偏好
- 先方案确认再改代码；喜欢分条编号反馈；先读截图再改 UI。