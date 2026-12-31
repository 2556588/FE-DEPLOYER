# FE-Deployer 前端工作台（v2 插件化扩展模块）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **状态说明**：本计划为 **v2 草案规划**，前提是 [原地升级 v1 计划](file:///D:/loongIn/project/FE-Deployer/docs/superpowers/plans/2026-12-31-inplace-workbench-v1.md) 全部验收完成。正式启动任一里程碑前，请先拍板下方 `V2-D1 ~ V2-D5`。

**Goal:** 在 `D:\loongIn\project\FE-Deployer` 的工作台 v1 壳层之上，通过 `Module Registry` 与 `AppSettings.enabledModules` 渐进接入 4 个彼此独立、可按需启停的扩展模块：**高频离线小工具箱 (`toolbox`)**、**轻量接口联调与 Mock (`api-mock`)**、**本机开发环境体检 (`env-doctor`)**、**AI Agent 会话管理 (`agents`)**。

**Architecture:** 复用 `FE-Deployer` 既有安全基线（`guardedHandle`、Zod IPC、`ElectronSecretStorage`、`CommandRunner`、`PlatformAdapter`、`TrayService`、`BundleService`、`src/index.css` 浅/深色 Token 与 `lucide-react`）。每个 v2 模块独立落盘自身 JSON、独立 IPC 路由文件、独立测试集，关闭模块时不挂载侧边栏/命令面板条目且不启动后台监听器或本地端口服务。

**Tech Stack:** 沿用 `FE-Deployer`（Node 24、Electron 44、Forge 7 Webpack + Fuses + Squirrel、React 18、TS 5.9 strict、Zod 4、Vitest 4、`lucide-react`）。禁止引入破坏 `AutoUnpackNativesPlugin` 或 `script-src 'self'` CSP 的重型原生依赖。

## Global Constraints

- 完全继承 v1 全局约束与 `FE-Deployer` 安全基线（`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、严格 CSP、`shell: false`、Fuses 全开、`safeStorage` 加密、原子写 + `.corrupt-<ts>.bak`）。
- **向后兼容**：不破坏 `configs/*.fe-deploy.json`（v2）、`projects.json`、`vault.json`、`history/deployments.json`、`branch-monitor-state.json`、`window.feDeployer` 既有方法。
- **独立可开关**：每个模块接入 `AppSettings.enabledModules`；默认关闭或可随时隐藏，保持纯发布/精简工作台用户界面克制。
- **零个人硬编码**：所有示例 URL、Mock 规则、Prompt 模板、Agent CLI 路径严禁写死个人数据。

## 待拍板决策（执行 v2 前确认）

| 编号 | 模块 | 待确认项 | 默认建议 |
| :--- | :--- | :--- | :--- |
| V2-D1 | `toolbox` | 剪贴板智能检测是「仅窗口聚焦时读取」还是「后台常驻轮询」？ | 建议**仅窗口聚焦时读取**（默认关闭后台监听），降低误读其他软件密码的风险 |
| V2-D2 | `api-mock` | 本地 Mock/代理服务绑定地址是否仅允许 `127.0.0.1`？ | 建议默认 `127.0.0.1`，仅显式开启「局域网调试」时弹窗确认后监听 `0.0.0.0` |
| V2-D3 | `api-mock` | 是否需要导入 OpenAPI/Swagger JSON 生成请求集合与 TS 类型？ | 建议作为 M2 可选第二步，首版先打通请求集合 + cURL 互转 + 响应转 TS + 本地 Mock |
| V2-D4 | `env-doctor` | `Node/nvm`、`registry` 切换是「只读诊断 + 生成复制命令」还是「一键执行切换」？ | 建议 `registry` 确认后一键切换；`Node/nvm` 只读诊断 + 给推荐命令（避免误改不同 nvm 工具环境） |
| V2-D5 | `agents` | AI Agent 会话采用「外部可见终端启动 CLI」还是「内置 `node-pty` + `xterm.js`」？ | 建议先走**外部可见终端启动 + 会话清单/Prompt 模板管理**（零原生编译风险、兼容 Fuses） |

## Review Focus

1. **`toolbox` 剪贴板智能检测泄露密钥或卡死界面** — 大文本（>512KB）跳过检测；与 `ClipboardGuard` 最近复制密钥哈希一致时直接忽略不回显（pinned in Task 1）。
2. **`api-mock` SSRF 与敏感 Header 导出泄露** — 主进程 HTTP 请求仅允许 `http:`/`https:`；Mock 默认仅绑 `127.0.0.1`；导出包剥离 `Authorization` / `Cookie` / `X-API-Key` 及标记 `secret: true` 的 Header 值（pinned in Task 3）。
3. **`api-mock` 退出遗留监听或端口释放慢** — 跟踪 active `net.Socket` 并在 `stop()` 及 `TrayService` 退出前销毁连接即时释放端口（pinned in Task 3）。
4. **`env-doctor` `.env` 编辑损坏注释/行尾或泄露密钥** — 无损保留注释、空行、引号与原始 `CRLF`/`LF`；疑似密钥键（`KEY|SECRET|TOKEN|PASSWORD|PRIVATE`）默认打码且永不进入导出包（pinned in Task 5）。
5. **`agents` 参数注入或误传敏感环境变量** — 结构化 `{ program, args }` 启动；不向 Agent 子进程注入 `Vault` 凭据或 `FE-Deployer` SSH 凭据（pinned in Task 7）。

---

## 里程碑 M1：高频离线小工具箱（`toolbox`）

### Task 1: 纯前端工具引擎、密钥防回显剪贴板识别与 Recipe 流水线

**Files:**
- Create: `src/shared/toolbox-types.ts`, `src/renderer/modules/toolbox/engines/data-tools.ts`, `src/renderer/modules/toolbox/engines/encoding-tools.ts`, `src/renderer/modules/toolbox/engines/style-tools.ts`, `src/renderer/modules/toolbox/engines/clipboard-detector.ts`, `src/renderer/modules/toolbox/engines/recipe-runner.ts`, `src/main/services/toolbox/recipe-store.ts`, `src/main/ipc/toolbox-handlers.ts`
- Modify: `src/main/services/clipboard-guard.ts`（暴露 `isLastSecretHash`）, `src/main/ipc/handlers.ts`, `src/preload.ts`
- Test: `tests/toolbox-engines.test.ts`, `tests/toolbox-detector.test.ts`, `tests/recipe-store.test.ts`, `tests/toolbox-handlers.test.ts`

- [ ] **Step 1: 编写失败测试**（JSON 格式化/Diff/→TS、JWT UTF-8 解码且标注未验签、Base64/URL/时间戳/颜色/`px↔rem`/正则、`runRecipe` 串联与出错保留输入、Review Focus #1 大文本 >512KB 与 `isSecret` 忽略、`RecipeStore` 原子写与 `.corrupt-*.bak`、`toolbox-handlers` Zod 校验）
- [ ] **Step 2: 运行 `npx vitest run tests/toolbox-engines.test.ts tests/toolbox-detector.test.ts tests/recipe-store.test.ts tests/toolbox-handlers.test.ts` 确认失败**
- [ ] **Step 3: 实现纯引擎、`RecipeStore`、`isLastSecretHash` 与 `toolbox` IPC**（零网络、零 `eval`）
- [ ] **Step 4: 运行测试 + typecheck 并提交**

### Task 2: `toolbox` 模块界面与 `Ctrl+K` 直达

**Files:**
- Create: `src/renderer/modules/toolbox/index.tsx`, `src/renderer/modules/toolbox/ToolboxView.tsx`, `src/renderer/modules/toolbox/RecipeBuilderModal.tsx`
- Modify: `src/renderer/module-registry.ts`
- Test: `tests/toolbox-view.test.tsx`

- [ ] **Step 1: 编写失败测试**（`Ctrl+K` 列单工具直达、聚焦时剪贴板推荐条及密钥屏蔽、关闭 `enabledModules.toolbox` 时隐藏）
- [ ] **Step 2: 运行 `npx vitest run tests/toolbox-view.test.tsx` 确认失败**
- [ ] **Step 3: 实现 `ToolboxView` 并注册模块**
- [ ] **Step 4: 运行测试 + typecheck 并提交**

---

## 里程碑 M2：轻量接口联调与 Mock（`api-mock`）

### Task 3: 请求集合存储、cURL/TS 转换、受控 HTTP Client 与本地 Mock/Proxy Server

**Files:**
- Create: `src/shared/api-mock-types.ts`, `src/main/services/api-mock/collection-store.ts`, `src/main/services/api-mock/curl-converter.ts`, `src/main/services/api-mock/mock-server.ts`, `src/main/services/api-mock/http-client.ts`, `src/main/ipc/api-mock-handlers.ts`
- Modify: `src/shared/bundle-types.ts`, `src/main/services/bundle-service.ts`, `src/index.ts`（退出前停止 Mock Server）, `src/preload.ts`
- Test: `tests/api-curl-converter.test.ts`, `tests/api-http-client.test.ts`, `tests/api-mock-server.test.ts`, `tests/api-collection-store.test.ts`, `tests/api-mock-handlers.test.ts`

- [ ] **Step 1: 编写失败测试**（cURL 解析与 fetch/axios 生成、Review Focus #2 `http:`/`https:` 协议白名单 + 默认 `127.0.0.1` + 导出剥离敏感 Header、Review Focus #3 `stop()` 即时释放 keep-alive socket + 规则优先级/代理转发、Vault 凭据主进程现解现填）
- [ ] **Step 2: 运行 `npx vitest run tests/api-curl-converter.test.ts tests/api-http-client.test.ts tests/api-mock-server.test.ts tests/api-collection-store.test.ts tests/api-mock-handlers.test.ts` 确认失败**
- [ ] **Step 3: 实现 `api-mock` 服务与 IPC**
- [ ] **Step 4: 运行测试 + typecheck 并提交**

### Task 4: `api-mock` 模块界面与 Vault/Toolbox 联动

**Files:**
- Create: `src/renderer/modules/api-mock/index.tsx`, `src/renderer/modules/api-mock/ApiMockView.tsx`, `src/renderer/modules/api-mock/RequestEditor.tsx`, `src/renderer/modules/api-mock/MockRulesPanel.tsx`
- Modify: `src/renderer/module-registry.ts`, `src/renderer/modules/projects/ProjectDetail.tsx`
- Test: `tests/api-mock-view.test.tsx`

- [ ] **Step 1: 编写失败测试**（环境切换替换 `{{baseUrl}}`、敏感 Header 打码、响应一键发往 `toolbox` 转 TS、切到 `0.0.0.0` 二次风险确认）
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现 `api-mock` UI 并注册模块**
- [ ] **Step 4: 运行测试 + typecheck 并提交**

---

## 里程碑 M3：本机开发环境体检（`env-doctor`）

### Task 5: 工具链探测服务与无损打码 `.env` 编辑器

**Files:**
- Create: `src/shared/env-doctor-types.ts`, `src/main/services/env-doctor/env-inspector.ts`, `src/main/services/env-doctor/dotenv-service.ts`, `src/main/ipc/env-doctor-handlers.ts`
- Modify: `src/preload.ts`, `src/main/ipc/handlers.ts`
- Test: `tests/env-inspector.test.ts`, `tests/dotenv-service.test.ts`, `tests/env-doctor-handlers.test.ts`

- [ ] **Step 1: 编写失败测试**（mock 探测 Node/npm/pnpm/yarn/bun/git/nvm/registry/`.nvmrc` 匹配、Review Focus #4 `.env` 往返无损保留注释/空行/引号/`CRLF` 及密钥键打码、`setRegistry` 拒绝非法 URL 与 shell 元字符）
- [ ] **Step 2: 运行 `npx vitest run tests/env-inspector.test.ts tests/dotenv-service.test.ts tests/env-doctor-handlers.test.ts` 确认失败**
- [ ] **Step 3: 实现 `env-inspector.ts`、`dotenv-service.ts` 与 IPC**
- [ ] **Step 4: 运行测试 + typecheck 并提交**

### Task 6: `env-doctor` 模块界面

**Files:**
- Create: `src/renderer/modules/env-doctor/index.tsx`, `src/renderer/modules/env-doctor/EnvDoctorView.tsx`, `src/renderer/modules/env-doctor/DotEnvEditor.tsx`
- Modify: `src/renderer/module-registry.ts`, `src/renderer/modules/projects/ProjectDetail.tsx`
- Test: `tests/env-doctor-view.test.tsx`

- [ ] **Step 1: 编写失败测试**（展示版本矩阵、高亮 `.nvmrc` 不匹配、默认打码疑似密钥、`setRegistry` 前弹窗确认）
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现 UI 并注册模块**
- [ ] **Step 4: 运行测试 + typecheck 并提交**

---

## 里程碑 M4：AI Agent 会话管理与 Prompt 模板（`agents`）

### Task 7: Agent CLI 探测、Prompt 模板库与受控外部会话启动

**Files:**
- Create: `src/shared/agent-types.ts`, `src/main/services/agents/agent-detector.ts`, `src/main/services/agents/agent-store.ts`, `src/main/ipc/agent-handlers.ts`
- Modify: `src/preload.ts`, `src/main/ipc/handlers.ts`
- Test: `tests/agent-service.test.ts`, `tests/agent-handlers.test.ts`

- [ ] **Step 1: 编写失败测试**（探测 `claude`/`gemini`/`codex` 与自定义路径、Review Focus #5 `confirmed: false` 拒绝启动、结构化 `{ program, args }`、不注入 Vault/SSH 凭据、`AgentStore` 模板变量与导出脱敏）
- [ ] **Step 2: 运行 `npx vitest run tests/agent-service.test.ts tests/agent-handlers.test.ts` 确认失败**
- [ ] **Step 3: 实现 `agent-detector.ts`、`agent-store.ts` 与 IPC**
- [ ] **Step 4: 运行测试 + typecheck 并提交**

### Task 8: `agents` 模块界面与 v2 全量验收

**Files:**
- Create: `src/renderer/modules/agents/index.tsx`, `src/renderer/modules/agents/AgentsView.tsx`, `src/renderer/modules/agents/PromptTemplateModal.tsx`
- Modify: `src/renderer/module-registry.ts`, `README.md`, `CHANGELOG.md`
- Test: `tests/agents-view.test.tsx`

- [ ] **Step 1: 编写失败测试**（展示已探测 CLI、Prompt 模板变量填充/复制、启动外部终端前确认预览）
- [ ] **Step 2: 运行测试确认失败**
- [ ] **Step 3: 实现 `AgentsView` 并注册模块与 `Ctrl+K` 快捷项**
- [ ] **Step 4: 执行全量门禁与 Windows 打包冒烟**
  - Run: `npm run verify:static && npm run package:verify && npm run make`
  - Expected: 全部既有测试 + v1 测试 + v2 18 份测试全部 PASS，ESLint/TS/schema/smoke 全过，Squirrel 安装包构建成功。
  - Commit: `git add . && git commit -m "feat(agents): complete v2 modular workbench expansion"`
