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

## 用户偏好
- 先方案确认再改代码；喜欢分条编号反馈；先读截图再改 UI。