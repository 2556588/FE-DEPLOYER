# FE-Deployer 项目长期笔记

## 架构约束（重要）
- `src/shared/config-schema.ts` 被 verify 脚本以原生 ESM（--experimental-strip-types）加载：除 zod 外**不能有运行时 import**；需 errors/types 运行时依赖的共享辅助放 `src/shared/deploy-environments.ts` 这类独立模块（类型-only import 不受影响）。
- `schemas/fe-deploy.schema.json` 由 zod 生成（draft-07），改 deployConfigSchema 后必须重生成保持 parity；**重生成用临时脚本**（scripts/tmp-gen-schema.mjs 模式，用后删；内联 node -e 会静默不执行）。
- 可选字段新增不 bump schemaVersion（zod passthrough）；跨字段校验在 validateEnvironmentDefinitions（保存时）和 validateConfig（发布时）。

## 核心模型（2026-12-12~15 落地）
- 多环境：顶层=默认环境，environments[] 附加（server 完整副本、source/deployment overrides）；凭据按环境独立（encryptedPassword 在各环境 server.authentication）；远端隔离靠 remotePath 不同（current/锁/releases 按 remotePath 推导）。
- `project.excludeFiles` 发布排除：replace/atomic 远端 prepare 从旧 target 复制回来（FE_DEPLOYER_PRESERVE_MISSING）。
- 磁盘预检：preflight 内 df -Pk（exit 78 FE_DEPLOYER_DISK_INSUFFICIENT），需求=(包+解压)×1.1，fail-open。
- 本地发布历史 + HistoryModal 自包含弹窗；渲染层弹窗约定：内联/独立组件 + trapModalTab + backdrop/Escape；测试放 renderer-state.test.tsx。

## 应用更新（2026-12-15）
- Electron autoUpdater + Squirrel RELEASES（不用 electron-updater）；feed=GitHub Releases /latest/download；app-settings.json 在 userData 根与项目配置分离；仅 packaged+win32+Update.exe 启用。发版：bump version → npm run make → 传 RELEASES+full.nupkg。

## 发布多选与监听（2026-12-15~29）
- DeployRequest.environmentIds 多目标串行发布（资源锁不支持并发），失败继续聚合 environmentResults；environmentId=凭据归属。
- branchMonitor.environmentIds 监听目标环境（缺省 ['default']）；仅共享目标分支一致的环境可勾选；检查点全部成功才前移；resource-busy 记 skippedBusy 保留待发布。
- 对比基准只认完整 40 位 SHA；发布成功检查点优先取部署结果回报的实际 commit（全部成功且一致），否则回退 pending；recordManualDeployment 同步手动发布；回滚不回退 checkpoint；force-push 删 checkpoint 提交走 diverged/invalidTarget。
- 通知：updateAvailable 按新 pending 只弹一次、点击 branch-monitor:navigate 定位；发布结果仅失焦弹、失败按 config+pending 去重；TaskbarUpdateIndicator win32 setOverlayIcon+flashFrame 按 getStatus 队列刷新；branch-monitor:check {manual:true} 解除忽略重提示。

## 门禁与发版（2026-12-28，v1.1.0）
- lint 覆盖 .ts/.tsx/.mjs；typecheck 双 tsconfig（scripts/*.mjs 用 allowJs/checkJs/NodeNext）；test:coverage 仅采集不设阈值。
- ipc-handlers.test.ts 是 IPC 集成测试（通道注册/非法参数/不可信 sender/损坏配置保护），伪造 IpcMainInvokeEvent。
- 发版 workflow：v* tag 触发 Windows 任务 verify:static→package:verify→make→gh release create --draft。

## 托盘 + 总览（2026-12-31）
- TrayService 注入式（data URL 图标）；closeToTray（默认 true）与 launchAtLogin（默认 false，win32 安装版）；红点角标 TRAY_ALERT_ICON_DATA_URL + setAlert 与任务栏角标同步。
- OverviewView 自包含，App.tsx view 整页切换（view-hidden 保模态挂载）；实时刷新 = viewRef + 2s 防抖静默 reload；弹窗挂 app-shell 顶层（view-hidden 遮挡 main 内弹窗）。

## 功能批次 6-10（2026-12-31 落地，未提交）
- 健康检查增强：keywords/pattern/urls（normalizeHealthCheckUrls + compileHealthCheckPattern 导出自 remote-deploy-service，orchestrator 复用）；无 keywords/pattern 不读响应体；inplace 失败一键回滚按钮（DeploymentResult.strategy）。
- 发布窗口：publishWindow {start,end} HH:mm 本机时间 [start,end) 支持跨零点；判定纯函数在 shared/deploy-environments.ts（shared 不能反向 import main）；窗口外 windowDeferred 不发布、待发布保留，60s 轮询到窗口自动接续。
- 任务面板：TaskQueueService 内存 50 条（sequence Map 同毫秒 tie-break、running 永不淘汰）；task-queue:list + :updated 推送；定位「运行中+最近结果」（资源锁立即失败非排队）。
- 版本管理面板：回滚弹窗 SHA-256 前 8 位/提交/说明 + 「对比提交」（deploy:version-diff → git.listCommits；getCommitSummaries 有 merge-base 祖先校验不适用回滚场景）。
- 监听前缀过滤：subjectPrefixes 门槛语义——全部不匹配且无 pending → checkpoint 前移 unchanged；命中任一前缀 → 待发布；**已有 pending 时新提交不受过滤并入**。UI 输入框在监听卡片（enabled 时显示）。
- 待办：多分支监听 branches[]（检查点按分支独立，状态模型重构）下一批做；watchTags 用户明确不做。

## 测试环境铁律
- vitest 不显式 import（globals:true 下炸 worker）；bash+主仓库 cwd 下 vi.mock('electron') 静默失效用 PowerShell；posixShellEnv() 修 sh.exe PATH（否则 pipeline 静默失败退出码 0）；toMatchObject 对数组要求长度一致（对 history[0] 断言）；JSX 多插值拼接文本用正则断言；PowerShell worker 时区与 bash 不同，窗口测试用相对时间构造（+3h 必不含、-1h~+1h 必含）。

## 用户偏好
- 先方案确认再改代码；喜欢分条编号反馈；先读截图再改 UI。
