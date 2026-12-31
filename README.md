# FE Deployer

一个面向前端项目的桌面构建发布工具。它把「选择项目 → 选择分支 → 安装依赖 → 执行构建 → 校验产物 → 打包 tar.gz → SSH/SFTP 上传 → 远程校验解压 → 健康检查/回滚」串成一个可追踪流程。

## 适用范围

- React、Vue、Angular、Vite、CRA、Next 导出的静态目录，以及没有 `package.json` 的静态项目。
- 本地 Git 仓库；Codeup 项目先在本机完成克隆，`origin`（或自定义 remote）指向 Codeup，工具负责 fetch 和分支切换。
- Linux 服务器，远程路径填写为部署目录，例如 `/home/mes-sass/mes.bc`。

默认构建行为是“切换当前项目分支”：目标分支留空时记录并使用当前分支；如果填写目标分支/标签/提交，则默认拒绝脏工作区、只允许 fast-forward 更新，并在构建完成后恢复原分支。

## 本地运行

要求 Node.js 24.19.0（项目根目录的 `.nvmrc` 已固定版本；Node 20.19.4 仅是早期兼容基线）：

```text
npm install
npm run typecheck
npm run lint:check
npm test
npm start
```

提交前可运行 `npm run verify:static`，它会串行执行 lint（含 `.ts/.tsx/.mjs`）、Node 24 类型检查（含 `scripts/*.mjs`）、完整测试、远端 shell 语法/文件系统契约和 `git diff --check`；Windows 发布包再运行 `npm run package:verify`（Forge Windows 目录 + 真实 EXE smoke）。需要覆盖率报告时运行 `npm run test:coverage`（仅生成 `coverage/` 文本与 HTML 报告，不设阈值）。正式发布还要求 GitHub Actions 中的 Windows 门禁和 Ubuntu 远端脚本门禁均成功；签名与发布始终是独立的显式操作。

生成桌面安装包/可分发目录：

```text
npm run package
npm run make
```

## 应用自动更新（Windows 安装版）

应用本身使用 Electron 内置 `autoUpdater` + Squirrel 的 `RELEASES` 协议自检更新，不引入额外依赖。**仅对通过 `Setup.exe` 安装的 Windows 版本生效**；开发模式和直接运行打包目录不检查更新。

### 首次配置

在「管理配置 → 应用设置 / 检查更新」中填写更新源，或点「填入本项目 GitHub Releases 地址」自动填入 `https://github.com/2556588/FE-DEPLOYER/releases/latest/download`。地址留空则完全关闭更新检查。

### 发布新版本（维护者）

1. 把 `package.json` 的 `version` 升到新版本号（如 1.0.0 → 1.0.1），执行 `npm run make`。
2. 在 GitHub 上创建 Release（如 tag `v1.1.0`），上传 `out/make/squirrel.windows/x64/` 中的三个附件：
   - `RELEASES`（文件名必须保持原样，无扩展名）
   - `fe-deployer-<新版本> Setup.exe`（Windows 安装程序）
   - `fe_deployer-<新版本>-full.nupkg`（完整更新包，自动更新下载使用；delta nupkg 可选，仅加速下载）
   - 也可以在推送 `v<版本>` 标签（或手动触发 Actions 的 Release Draft 工作流）后，由工作流自动完成静态门禁、打包与 `npm run make`，并把上述三个附件附加到一个**草稿** GitHub Release；检查无误后再手动发布该草稿。发布标签必须与 `package.json` 版本一致，否则工作流失败。
3. `/releases/latest/download/<文件名>` 会自动指向最新 Release 的同名附件，因此 feed 地址固定不变，以后每次只需发布附件。

版本号来自 `package.json`，`RELEASES` 中的版本必须高于本机安装版本才会触发更新。GitHub Release 附件走 CDN，需确保网络可达；私有仓库不可用（Squirrel 更新请求不带鉴权）。

### 更新行为

- 启动 30 秒后静默检查一次（可在应用设置中关闭），也可随时点「检查更新」；检查失败不打扰、只在设置里显示错误。
- 发现新版本后 Squirrel 自动下载；下载完成弹出横幅「立即更新并重启 / 稍后」。
- **发布任务进行中拒绝重启更新**，避免中断构建/上传；更新需要用户显式确认，绝不强制重启。
- 更新包由 Squirrel 按 `RELEASES` 中的 SHA1 校验完整性；签名仍是独立、显式的发布步骤，不在自动更新流程内。

## 应用设置与托盘常驻

应用设置弹窗（右上角齿轮）提供两个常驻相关开关：

- **关闭窗口时最小化到系统托盘**（默认开启）：点窗口 × 只是隐藏到托盘，分支监听、系统通知、托盘角标继续运行；真正退出要走托盘图标右键菜单的「退出」。应用设置里关闭后，× 恢复为正常关闭行为。启动时的冒烟检查（`--smoke-check`）不受该开关影响，不会驻留。
- **开机自启动**（默认关闭）：仅对 Windows 安装版生效，开发模式（`npm start`）和免安装运行不生效。

托盘图标提供「打开主窗口」和「退出」两项；待发布更新时托盘图标会叠加红点角标提醒。

## 配置文件

配置保存在 Electron 的用户数据目录 `configs/*.fe-deploy.json`，而不是被打包项目目录。每个项目/环境一个文件，界面可以新增、复制、导入、删除和选择配置。为避免应用没有可用配置，界面和注册表都会保留至少一个配置文件。

旧配置中的 `source.provider` 已废弃：所有代码托管平台统一通过本地 Git 仓库及 `source.remote` 使用。读取含该字段的配置时界面会显示迁移警告，保存后该字段会被移除。

示例：

```json
{
  "$schema": "./schemas/fe-deploy.schema.json",
  "schemaVersion": 2,
  "id": "mes-web-prod",
  "displayName": "MES Web 生产环境",
  "source": {
    "remote": "origin",
    "refType": "branch",
    "defaultRef": "",
    "checkoutMode": "switchCurrent",
    "fetchBeforeBuild": true,
    "updateStrategy": "fastForwardOnly",
    "dirtyWorkspacePolicy": "block",
    "autoStash": false,
    "restoreOriginalBranch": true,
    "restoreDependencies": true,
    "artifactPolicy": "preserve",
    "dependencyInstallPolicy": "always",
    "allowTemporaryChange": true,
    "includeUncommittedChanges": false,
    "submodules": false
  },
  "project": {
    "directory": "D:/work/mes-web",
    "packageManager": "auto",
    "install": { "program": "npm", "args": ["ci"] },
    "build": { "program": "npm", "args": ["run", "build"] },
    "artifactDirectory": "build",
    "requiredFiles": ["index.html"]
  },
  "server": {
    "host": "192.168.1.20",
    "port": 22,
    "username": "deploy",
    "authentication": { "type": "password", "savePassword": false },
    "remotePath": "/home/mes-sass/mes.bc",
    "hostFingerprint": "SHA256:请通过首次连接确认后填写"
  },
  "deployment": {
    "strategy": "replace",
    "archiveFormat": "tar.gz",
    "keepReleases": 5,
    "healthCheck": { "enabled": false, "timeoutMs": 15000, "expectedStatus": 200 },
    "maxArtifactBytes": 1073741824
  }
}
```

对于只包含 `build`/`dist` 生成目录的项目，可以将 `artifactPolicy` 设置为 `clean`，构建前直接清理旧产物，避免跨磁盘暂存；代价是构建失败时不会保留旧的本地生成目录。`dependencyInstallPolicy` 设置为 `ifMissing` 或 `ifLockChanged` 后，已有可复用依赖时会跳过重复安装；切换不同分支且锁文件变化时仍会重新安装。需要保留原工作区完整状态的项目继续使用默认的 `preserve` 和 `always`。

当 `keepReleases > 0` 且远端策略既不是 `merge` 也不是 `inplace` 时，远端会把版本解压到隐藏的版本目录，再用符号链接原子切换到发布目录；同一干净 Git 提交会复用已有版本并跳过重复上传。工作区有未提交变更时会使用带时间戳的发布 ID，避免误复用。将 `keepReleases` 设为 `0` 或选择 `merge` 会保留传统的 stage → 目录替换流程。

### 原地解压策略（`inplace`）

`inplace` 不创建符号链接、不整体移动发布目录。工具会在发布目录同级的 `.<目录名>.fe-deployer/packages` 控制目录中保存发布包，将发布包先上传为 `.part` 临时文件，完成 SHA-256 和 tar 可读性校验后再原子重命名为正式包，然后直接叠加解压到发布目录。

解压行为是“覆盖同名文件 + 保留旧文件”：新包中存在的同名文件会更新，新包中不存在的旧文件不会删除；这适合需要保留服务器中已有文件或保留历史压缩包的场景。每次成功完成健康检查后，工具只会清理同级控制目录 `.<目录名>.fe-deployer/packages` 中自己生成的 `fe-deployer-*.tar.gz` 与对应校验文件，且至少保留当前和上一次发布包。控制目录不应位于 Web 服务可访问范围内。

原地解压没有目录快照，因此解压开始后若 SSH 中断、磁盘写满或健康检查失败，目录可能处于新旧文件混合状态。工具会报告“部分成功”并保留发布包供人工处理，但不会把该状态错误标记为已自动回滚。若当前远程发布目录本身是旧策略生成的符号链接，原地发布会在上传前拒绝执行；请先完成一次性迁移，将其转换为真实目录。

密码和私钥不会以明文写入配置。只有勾选“保存凭据”并点击“保存配置”时，才使用 Windows DPAPI 加密。临时修改、临时密码和临时主机指纹只用于当前任务。

### 配置版本迁移

应用当前写入配置版本 2。首次加载版本 1 配置时，会先校验并在原文件旁生成带时间戳的 `.v1-*.bak` 备份，再通过临时文件原子替换为版本 2；备份不会被覆盖。版本高于 2 的配置以只读方式拒绝加载，原文件保持不变，升级应用后再处理。

以下来源选项具有明确的安全语义：`allowedRefs` 支持精确值和 `*` 通配；`submodules` 会执行递归初始化/更新；`includeUncommittedChanges` 只有在允许脏工作区时才可用；`allowTemporaryChange=false` 会在构建结束检查并拒绝修改产物目录、`node_modules` 之外的源文件。`autoStash=true` 与临时 worktree 当前会在任何文件/分支变更前明确拒绝（尚未开放），不会静默忽略配置。`project.nodeVersion` 只接受当前应用运行时的完整版本、主版本或主次版本匹配，应用不会在发布中自动切换 Node。

## Codeup 和云效的两种用法

### 桌面工具直接发布

1. 在 Codeup 创建仓库并复制到本机，例如 `git clone <Codeup 仓库地址>`。
2. 在工具中把“来源类型”选为“Codeup 仓库（本地已克隆）”，远程名称填 `origin`。
3. 点击“读取分支”，选择分支；目标分支留空就是当前项目分支。
4. 填写 SSH 服务器和远程路径，首次连接确认主机指纹，再点击“开始构建并发布”。

这种方式适合内网和人工发布。它不调用 Codeup 的远程构建 API，构建发生在当前电脑；Codeup 只负责远端 Git 源和分支。

#### 监听远端分支并自动发布

在配置的“分支与 Codeup → 远端更新监听”中，可单独开启该配置的监听，默认关闭。应用运行时立即检查一次，之后默认每 5 分钟 fetch 并检查明确选择的目标分支；关闭窗口时默认驻留系统托盘继续监听（可在应用设置关闭），只有真正退出应用或系统休眠时才会停止。

发现更新后，默认弹出发布确认，说明预填上次成功发布之后的 Git 提交记录（短 SHA 和提交摘要）。可以修改说明、留空继续使用提交记录，或选择“稍后”保留更新待处理。也可开启“有更新时无需确认，自动构建并发布”；此模式仍遵循现有主机指纹、凭据、构建、健康检查和回滚规则。若启用“每次发布要求输入配置名称确认”，自动发布不可用，手动确认时仍需输入名称。

首次启用只记录当前远端提交作为基线，不立即发布旧提交。发布失败或取消不会推进检查点，后续会重试；主界面手动发布成功后，若所有监听目标环境均成功且实际部署提交一致，会自动把检查点同步到该提交并清除待发布提示（失败、已回滚或提交不一致时不推进检查点）。一键回滚到旧版本不会倒退监听检查点，避免自动发布立刻把版本推回去，之后远端出现的新提交仍会正常提示重试。同一配置多环境时，可在监听设置中勾选多个目标环境（默认环境以及共享目标分支一致的环境；覆盖了不同分支的环境不可勾选），发布时按配置顺序依次串行发布，失败后继续剩余环境，各环境使用各自已保存的发布说明与凭据；未勾选时使用默认环境。若任一目标环境开启“每次发布要求输入配置名称确认”，自动发布不可用且整体发布前会弹窗要求确认。

每个配置保留最近 50 次检查结果，包含首次基线、无更新、发现更新、发布成功或失败、检查失败、项目忙时跳过和目标分支无效等结果。记录保存在应用本地用户数据目录的 `branch-monitor-state.json`，随应用重启保留；应用关闭期间不会生成检查记录。记录只保留简短错误摘要，不保存凭据或完整命令输出。删除配置时会一并清理对应的检查点和历史记录。

#### 发布总览仪表盘

顶栏的「发布总览」按钮切换到多配置聚合视图：每个配置一张卡片，逐环境展示服务器地址与远程目录、线上版本（releaseId、提交短 SHA、部署时间、发布说明）、最近一次本地发布的状态与时间，以及远端分支监听状态（如「待发布 N 条提交」）。卡片上的「打开配置」可跳回工作台编辑该配置。

线上版本需要点击「刷新线上版本」按需读取：应用按配置顺序逐环境建立只读 SSH 连接读取 current 指针，逐行回报进度；使用各环境已保存的加密凭据，不跳过主机指纹校验，因此未保存指纹的环境会提示「先在配置里连接一次并保存指纹」。单环境读取失败不影响其余环境。监听状态或发布结果变化时，总览会自动刷新本地聚合信息。

### 云效流水线发布（生产推荐）

云效中建议建立一条 Codeup 流水线：

1. 代码源选择 Codeup，配置凭据/服务连接，开启分支或标签触发。
2. 构建节点选择和**目标前端项目**一致的 Node 版本，在目标前端项目目录执行 `npm ci`（或 `pnpm install --frozen-lockfile`）及该项目自身的构建命令（例如其 `package.json` 中的 `npm run build`；不是本工具仓库的构建命令）。
3. 产物目录按项目填写 `build`、`dist` 等，流水线发布物只上传该目录。
4. 部署节点使用云效主机组或 SSH 服务连接，服务器端执行校验、解压和切换；不要把密码写入脚本。
5. 配置审批、发布窗口、失败通知、健康检查和回滚保留数。

桌面工具与云效可以共存：开发/测试环境用桌面工具快速验证，生产环境把同样的项目目录、构建命令、产物目录和健康检查规则迁移到云效流水线。此前“本地 CLI + SSH/rsync”方案依赖开发机环境、密钥管理和审计较弱；本项目已在桌面端加入配置隔离、系统安全存储、主机指纹、发布日志和恢复日志，但生产发布仍建议以云效的服务连接、权限和审批作为最终控制面。

## 远程服务器要求

- SSH 用户至少拥有远程发布目录的读写和重命名权限。
- 服务器需要 `tar`，以及 `sha256sum` 或 `shasum`；工具会在测试连接时探测。
- `replace` / `atomic` 等策略会在远程目录同级创建临时上传目录、版本目录、stage 目录和 backup 目录；版本化策略通过符号链接原子切换。
- `inplace` 需要远程发布目录以及同级 `.<目录名>.fe-deployer/packages` 控制目录的读写权限，不使用符号链接或目录替换。
- 目录切换策略健康检查失败时会把新目录移到失败保留目录，并将 backup 恢复为当前版本；`inplace` 不具备精确自动回滚能力。

## 安全和恢复设计

- Electron renderer 不接触 Node 文件系统和 SSH 密钥，只通过受限 preload IPC 调用主进程。
- 命令使用 `spawn(..., shell:false)`，路径通过相对路径/绝对路径校验和 shell 引号处理。
- 默认阻止脏工作区切换、禁止强制 reset，分支更新使用 `merge --ff-only`。
- 每次任务在用户数据目录写入恢复日志；大型 session 临时目录优先放在项目所在磁盘，避免 Windows 跨盘复制。应用中断后，重新打开工具会显示“未完成的本地恢复任务”，可恢复原分支和原产物，已结束任务的日志和临时目录会在启动时回收。
- 每次任务结果会写入用户数据目录 `history/deployments.json`，只保留最近 500 条且不超过 90 天；历史记录只包含脱敏的状态、摘要和指标，不保存凭据、本地绝对路径或完整命令输出。
- 远端按 SHA-256 校验包内容，只有校验通过并确认必需文件存在后才切换目录。
