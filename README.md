# FE Deployer

一个面向前端项目的桌面构建发布工具。它把「选择项目 → 选择分支 → 安装依赖 → 执行构建 → 校验产物 → 打包 tar.gz → SSH/SFTP 上传 → 远程校验解压 → 健康检查/回滚」串成一个可追踪流程。

## 适用范围

- React、Vue、Angular、Vite、CRA、Next 导出的静态目录，以及没有 `package.json` 的静态项目。
- 本地 Git 仓库；Codeup 项目先在本机完成克隆，`origin`（或自定义 remote）指向 Codeup，工具负责 fetch 和分支切换。
- Linux 服务器，远程路径填写为部署目录，例如 `/home/mes-sass/mes.bc`。

默认构建行为是“切换当前项目分支”：目标分支留空时记录并使用当前分支；如果填写目标分支/标签/提交，则默认拒绝脏工作区、只允许 fast-forward 更新，并在构建完成后恢复原分支。

## 本地运行

要求 Node.js 20.19.4（项目根目录的 `.nvmrc` 已固定版本）：

```text
npm install
npm run typecheck
npm run lint:check
npm test
npm start
```

生成桌面安装包/可分发目录：

```text
npm run package
npm run make
```

## 配置文件

配置保存在 Electron 的用户数据目录 `configs/*.fe-deploy.json`，而不是被打包项目目录。每个项目/环境一个文件，界面可以新增、复制、导入、删除和选择配置。为避免应用没有可用配置，界面和注册表都会保留至少一个配置文件。

示例：

```json
{
  "$schema": "./schemas/fe-deploy.schema.json",
  "schemaVersion": 1,
  "id": "mes-web-prod",
  "displayName": "MES Web 生产环境",
  "source": {
    "provider": "codeup",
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

`inplace` 不创建符号链接、不整体移动发布目录。工具会在指定的远程发布目录中创建仅供工具使用的 `.fe-deployer/packages` 子目录，将发布包先上传为 `.part` 临时文件，完成 SHA-256 和 tar 可读性校验后再原子重命名为正式包，然后直接叠加解压到发布目录。

解压行为是“覆盖同名文件 + 保留旧文件”：新包中存在的同名文件会更新，新包中不存在的旧文件不会删除；这适合需要保留服务器中已有文件或保留历史压缩包的场景。每次成功完成健康检查后，工具只会清理 `.fe-deployer/packages` 中自己生成的 `fe-deployer-*.tar.gz` 与对应校验文件，且至少保留当前和上一次发布包。请在 Web 服务器中拒绝外部访问 `.fe-deployer/`，避免发布包被下载。

原地解压没有目录快照，因此解压开始后若 SSH 中断、磁盘写满或健康检查失败，目录可能处于新旧文件混合状态。工具会报告“部分成功”并保留发布包供人工处理，但不会把该状态错误标记为已自动回滚。若当前远程发布目录本身是旧策略生成的符号链接，原地发布会在上传前拒绝执行；请先完成一次性迁移，将其转换为真实目录。

密码和私钥不会以明文写入配置。只有勾选“保存凭据”并点击“保存配置”时，才使用操作系统安全存储（Windows DPAPI/macOS Keychain/Linux Secret Service）加密。临时修改、临时密码和临时主机指纹只用于当前任务。

## Codeup 和云效的两种用法

### 桌面工具直接发布

1. 在 Codeup 创建仓库并复制到本机，例如 `git clone <Codeup 仓库地址>`。
2. 在工具中把“来源类型”选为“Codeup 仓库（本地已克隆）”，远程名称填 `origin`。
3. 点击“读取分支”，选择分支；目标分支留空就是当前项目分支。
4. 填写 SSH 服务器和远程路径，首次连接确认主机指纹，再点击“开始构建并发布”。

这种方式适合内网和人工发布。它不调用 Codeup 的远程构建 API，构建发生在当前电脑；Codeup 只负责远端 Git 源和分支。

### 云效流水线发布（生产推荐）

云效中建议建立一条 Codeup 流水线：

1. 代码源选择 Codeup，配置凭据/服务连接，开启分支或标签触发。
2. 构建节点选择和项目一致的 Node 版本，执行 `npm ci`（或 `pnpm install --frozen-lockfile`）及 `npm run build`。
3. 产物目录按项目填写 `build`、`dist` 等，流水线发布物只上传该目录。
4. 部署节点使用云效主机组或 SSH 服务连接，服务器端执行校验、解压和切换；不要把密码写入脚本。
5. 配置审批、发布窗口、失败通知、健康检查和回滚保留数。

桌面工具与云效可以共存：开发/测试环境用桌面工具快速验证，生产环境把同样的项目目录、构建命令、产物目录和健康检查规则迁移到云效流水线。此前“本地 CLI + SSH/rsync”方案依赖开发机环境、密钥管理和审计较弱；本项目已在桌面端加入配置隔离、系统安全存储、主机指纹、发布日志和恢复日志，但生产发布仍建议以云效的服务连接、权限和审批作为最终控制面。

## 远程服务器要求

- SSH 用户至少拥有远程发布目录的读写和重命名权限。
- 服务器需要 `tar`，以及 `sha256sum` 或 `shasum`；工具会在测试连接时探测。
- `replace` / `atomic` 等策略会在远程目录同级创建临时上传目录、版本目录、stage 目录和 backup 目录；版本化策略通过符号链接原子切换。
- `inplace` 需要远程发布目录及其 `.fe-deployer/packages` 子目录的读写权限，不使用符号链接或目录替换。
- 目录切换策略健康检查失败时会把新目录移到失败保留目录，并将 backup 恢复为当前版本；`inplace` 不具备精确自动回滚能力。

## 安全和恢复设计

- Electron renderer 不接触 Node 文件系统和 SSH 密钥，只通过受限 preload IPC 调用主进程。
- 命令使用 `spawn(..., shell:false)`，路径通过相对路径/绝对路径校验和 shell 引号处理。
- 默认阻止脏工作区切换、禁止强制 reset，分支更新使用 `merge --ff-only`。
- 每次任务在用户数据目录写入恢复日志；大型 session 临时目录优先放在项目所在磁盘，避免 Windows 跨盘复制。应用中断后，重新打开工具会显示“未完成的本地恢复任务”，可恢复原分支和原产物，已结束任务的日志和临时目录会在启动时回收。
- 远端按 SHA-256 校验包内容，只有校验通过并确认必需文件存在后才切换目录。
