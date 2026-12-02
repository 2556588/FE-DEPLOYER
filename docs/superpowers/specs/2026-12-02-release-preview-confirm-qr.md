# 方案：发布内容预览 / 生产二次确认 / APK 下载二维码

日期：2026-12-02
状态：待确认
范围：三个低难度功能合并为一个迭代，均向后兼容，不 bump schemaVersion。

## 背景

- 远端每次发布已写入按版本的 manifest（`<控制目录>/manifests/<releaseId>.json`），但**不含 commit/branch**；本地发布历史记录也没有 configId，无法按配置回查"当前线上是哪个提交"。
- 渲染层依赖仅有 react/zod/ssh2/tar，无二维码库。
- 发布按钮（`开始构建并发布`）当前一键直发，生产环境没有阻拦。

## 功能 1：发布内容预览（当前线上 → 目标提交的 diff 列表）

### 数据源设计

采用**远端 current 指针**方案：每次发布成功（健康检查通过）后，在控制目录额外写入 `manifests/current.json`：

```json
{ "pointerVersion": 1, "releaseId": "...", "commit": "...", "branch": "...", "artifactSha256": "...", "deployedAt": "ISO 时间" }
```

- 优点：所有策略（atomic/versioned、inplace）统一"读一个文件"即可拿到线上版本，不需要按策略分别解析 symlink/最新包；写入时机复用现有 `writeStateManifest` 附近的成功路径，改动集中。
- 兼容：旧部署没有 current.json，读取返回 `undefined`，UI 降级提示"无法获取当前线上版本（完成一次新版本发布后可用）"。读取端所有字段 optional，容错。

### 主进程改动

1. `remote-deploy-service.ts`：发布成功路径写入 `current.json`（原子写：先 `.part` 再 rename，与包上传同惯例）。
2. 新增 `readRemoteCurrentDeployment(connection, controlRootPath)`：`cat` 该文件 + JSON 解析，失败/缺失返回 `undefined`，绝不抛错中断。
3. `RemoteDeploymentState` 增补 `commit`/`branch` 字段并写入按版本 manifest（顺带补齐，供远端排查）。
4. 新 IPC `deploy:remote-commit`：入参复用 `sshTestArgsSchema` 的三元组（config/credentials/trustUnknownHost）。主流程：SSH 连接（复用首次指纹确认机制）→ 定位控制目录（复用现有路径推导函数）→ 读 current.json → 返回 `{ commit?: string; branch?: string; strategy: string }`。**只读操作，不触碰任何远端状态。**
5. `git-service.ts` 新增 `listCommits(directory, fromCommit, toRef, remote)`：执行
   `git log --no-decorate --pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s <from>..<to>`，`--max-count=50`，解析为 `{ fullHash, shortHash, author, date, subject }[]`。
6. 新 IPC `git:log-between`：`(directorySchema, from, to)`，zod 校验同现有目录参数。

### 渲染层改动

- 发布区"开始构建并发布"旁新增「预览本次发布内容」按钮（disabled 条件与发布按钮一致）。
- 点击 → 弹窗：先并行请求远端 current + 目标 ref 解析；展示目标分支/ref、当前线上 commit（短 hash + branch）、提交列表表格（hash/作者/日期/说明）。
- 边界降级：
  - 远端拿不到 current → 只显示目标 ref 与提示文案；
  - `git log` 为空 → "目标版本与线上一致，无新增提交"；
  - `includeUncommittedChanges` 且工作区脏 → 顶部黄条"将包含未提交的本地变更，diff 不含这部分内容"；
  - 无已保存凭据且输入框为空 → 提示先填写凭据。

### 测试

- `remote-deploy-service` 测试：current.json 写入与原子性、读取容错（缺失/坏 JSON）。
- `git-service` 测试：listCommits 解析（本地 fixture 仓库，`from..to` 边界）。
- `ipc-schemas`：两个新 schema。
- renderer：预览弹窗的加载/降级/空列表三种状态。

## 功能 2：生产环境发布二次确认

### 配置

`deployment.requireDeployConfirm?: boolean`（optional，默认关闭）。旧配置零迁移，UI 不勾选即不启用。

### 行为

- 服务器/部署设置区新增开关：「发布前需输入配置名称确认（建议生产环境开启）」。
- `startDeploy()` 入口拦截：开关开启时先弹确认弹窗，展示 **displayName、目标 ref、server.host、remotePath** 四项关键信息，要求在输入框**完整输入配置 displayName**（区分大小写）后「确认发布」按钮才可用；Esc/取消不发布。
- **每次发布都要求重新确认**，不做"本次会话已确认"记忆——安全属性不允许被遗忘。

### 测试

- config-schema：新字段解析。
- renderer：输错名称不能点确认、正确名称放行、取消不触发 deploy:start。

## 功能 3：APK 下载二维码

### 配置

`server.downloadUrl?: string`（optional，max 4096）。服务器区块新增输入框「APK 下载地址（可选）」，placeholder：`http://192.168.1.20:8080/apk/app-release.apk`。

> 说明：下载 URL 取决于服务器如何起 Web 服务（端口/路径映射无法从 SSH 信息推导），因此必须由用户显式填写，不做自动拼接。

### 行为

- 新增依赖 `qrcode`（运行时）+ `@types/qrcode`（dev）。渲染层直接生成 dataURL，**无新 IPC**。
- `project.type === 'reactNative'` 且发布成功时，结果横幅出现「APK 下载二维码」按钮 → 弹窗：二维码图、完整 URL、`复制链接`（clipboard）、`保存 PNG`（a[download]）。
- `downloadUrl` 未配置时按钮不出现，输入框旁给出提示文案。字段对所有类型开放（将来静态站也能用），但入口仅 RN 类型展示。

### 测试

- config-schema：新字段。
- renderer：QR 弹窗渲染（mock qrcode 库）、复制/下载按钮可点。

## 实施顺序与工作量

| 步骤 | 内容 | 规模 |
|---|---|---|
| 1 | 功能 2 二次确认（最小、纯增量） | 小 |
| 2 | 功能 3 二维码（独立，加一个依赖） | 小 |
| 3 | 功能 1 发布预览（涉及 manifest + 2 个 IPC + git log） | 中 |

每步独立提交，`npm run verify:static` 门禁后进入下一步。预计总代码量：主进程 ~150 行，渲染层 ~300 行（含弹窗），测试 ~150 行。

## 风险与边界

- `deploy:remote-commit` 会建立 SSH 连接：必须走与 ssh:test 相同的指纹信任与凭据解析路径，不得绕过；连接失败静默降级，不影响发布主流程。
- current.json 只在**新版本发布成功后**出现，旧服务器需要发一次才有数据——在 UI 文案中明确说明。
- 二维码内容为用户配置的 URL，仅做编码展示，渲染层不做任何 URL 解析/跳转逻辑。
