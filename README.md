# codex-leash

基于 Bun + TypeScript 的轻量 MCP（Model Context Protocol）桥接与线程调度器，用于在上游编排器（例如 Gemini / Antigravity）与 `codex app-server` 之间建立可控、可复用上下文、精简输出且具备安全审批边界的协作通道。

最新版本说明见 [v0.1.0 双语发行说明](docs/releases/v0.1.0.md)。

## 核心能力

- **极简双工具 MCP 面板与原生规范注入**（[`src/index.ts`](src/index.ts)、[`src/prompts.ts`](src/prompts.ts)）：
  - 仅向上游暴露 `codex_work` 与 `codex_reset` 两个工具，减少上下文占用。
  - 在 `McpServer` 初始化时注入精简 `instructions`（≤ 600 字符代理上限），并在工具及字段 `description` 中兜底约束英文派工规范、功能级分工边界与 `feature_tag` 复用规则。
  - 可选增强 skill 位于 [`skills/codex-worker/SKILL.md`](skills/codex-worker/SKILL.md)；不安装 skill 的客户端亦可开箱使用原生注入。
- **持久化的 `(cwd, feature_tag)` 线程路由与自动降级**（[`src/thread-store.ts`](src/thread-store.ts)）：
  - 将 `normalize(cwd) + "::" + feature_tag` 映射为 `threadId`，默认持久化至 `~/.cache/codex-leash/threads.json`（可通过 `CODEX_LEASH_THREADS_PATH` 覆盖）。
  - 命中已有记录时走 `thread/resume` 延续会话；若服务端线程已过期或不存在，自动降级为 `thread/start` 并更新本地映射。
- **工作区自动审批安全策略**（[`src/approval-policy.ts`](src/approval-policy.ts)）：
  - 对 `item/commandExecution/requestApproval` 与 `item/fileChange/requestApproval` 按段级 shell 解析与 `realpath` 工作区边界判定：工作区内的常规读写与构建测试命令自动 `accept`；越界目录/文件、提权（`sudo`/`su`）、强推（`git push -f` / `+refspec`）、递归强删越界/根目标、`bash`/`python` 等 `-c`/`-e` 不可检视载荷、`find -delete`、`xargs` 写动词、`mkfs*`、系统目录/裸磁盘设备写入及越界重定向自动 `decline`，并以 `declined_approvals` 随成功载荷上报。
  - 遗留 v1 审批类型（`applyPatchApproval`、`execCommandApproval`）保守拒绝；未覆盖策略的其他服务端反向请求返回 JSON-RPC 错误，避免客户端与服务端互等挂死。
- **流式输出精简与错误透传**（[`src/index.ts`](src/index.ts)、[`src/codex-client.ts`](src/codex-client.ts)）：
  - 订阅 `item/started`、`item/completed`、`item/agentMessage/delta` 与 `turn/completed`：优先保留 `final_answer` 回复，过滤 `commentary` 中间叙事、命令 stdout（`commandExecution` / `item/commandExecution/outputDelta`）、tool-call 原始载荷、推理链与补丁 diff 噪音。
  - 仅提取 `status === "completed"` 的 `fileChange` 路径进入 `changed_files`。
  - `turn/completed` 的 `failed` / `interrupted` 终态与请求错误统一映射为精简的 MCP `isError: true`；对服务端 `-32001` 过载错误实施指数退避重试（最多 3 次）。
- **多传输接入与实时监工**（[`src/codex-client.ts`](src/codex-client.ts)）：
  - 通过环境变量 `CODEX_ENDPOINT` 在 `stdio`（默认，拉起并托管 `codex app-server` 子进程）、`ws://host:port` / `wss://...` 与 `unix://<path>`（含指向 `$CODEX_HOME/app-server-control/app-server-control.sock` 的裸 `unix://`）之间切换，支持通过 `codex --remote` 实时观察执行过程。

## 环境要求与兼容性

- **Bun**：`1.4.5+`（实测基线 `1.4.5`）
- **Codex CLI**：`0.171.0`（[`src/generated/`](src/generated/index.ts) 由 `codex app-server generate-ts --out ./src/generated` 生成，与协议版本严格绑定）
- **关键依赖**：`@modelcontextprotocol/sdk@^1.32.2`（v1 稳定线）、`zod@^4.6.7`

## 快速开始

### 1. 安装依赖与检查

```bash
bun install
bun run check
bun test
```

### 2. 作为 MCP Server 启动

```bash
bun run start
# 等价于：bun run src/index.ts
```

日志与诊断信息统一输出到 `stderr`，`stdout` 保持为纯净的 MCP JSON-RPC 协议通道。

MCP 客户端配置示例（stdio）：

```json
{
  "mcpServers": {
    "codex-leash": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/codex-leash/src/index.ts"],
      "env": {
        "CODEX_ENDPOINT": "stdio"
      }
    }
  }
}
```

> **客户端请求超时必读**：`@modelcontextprotocol/sdk` v1 的 `client.callTool` 默认超时为 **60 秒**，真实 Codex turn 往往超过该时间。上游编排器调用 `codex_work` 时务必将超时调大至 **≥ 300 秒**（在 v1 TypeScript SDK 中 `options` 是第三个参数：`client.callTool(params, undefined, { timeout: 300_000 })`）。

### 3. 连接外部 `codex app-server` 实时监工（可选）

终端 A 启动外部 WebSocket 服务端：

```bash
codex app-server --listen ws://127.0.0.1:4500
```

终端 B 挂载实时 TUI 监工：

```bash
codex --remote ws://127.0.0.1:4500
```

在终端 C 校验端点连通性，并为上游 MCP 客户端配置 `CODEX_ENDPOINT=ws://127.0.0.1:4500`：

```bash
CODEX_ENDPOINT=ws://127.0.0.1:4500 bun run verify-ws
```

## 工具与接口说明

### `codex_work`

派发目标明确、边界清晰的功能开发、缺陷修复或测试任务到 Codex。

输入参数：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `cwd` | `string` | 是 | — | 目标项目绝对路径，同时作为审批边界与线程路由键组成部分 |
| `feature_tag` | `string` | 是 | — | 模块/功能标签（如 `"auth-fix"`）；连续工作保持相同值以复用线程 |
| `prompt` | `string` | 是 | — | 英文任务指令，包含目标、已知范围、禁止修改边界与验收命令 |
| `effort` | `string` | 否 | `"medium"` | 推理档位（字符串透传：`low`、`medium`、`high` 及模型支持的更高档位） |
| `allowed_files` | `string[]` | 否 | — | 允许修改的文件路径列表，自动格式化写入指令头部以防跑偏 |

成功返回（JSON 文本）：

```json
{
  "thread_id": "...",
  "reused": false,
  "summary": "...",
  "changed_files": ["src/example.ts"]
}
```

当本轮存在被安全策略拒绝的审批请求时，附加 `declined_approvals: [{ method, reason }]`；当执行失败或被中断时返回 `isError: true` 与精简错误原因。

### `codex_reset`

删除 `(cwd, feature_tag)` 对应的本地线程映射，使下一次 `codex_work` 重新开启全新线程。

输入参数：`cwd`（`string`，必填）、`feature_tag`（`string`，必填）。
成功返回：`{ "reset": true | false }`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CODEX_ENDPOINT` | 未设置（等价 `stdio`） | 传输端点：`stdio`、`ws://host:port`、`wss://...`、`unix://<path>` 或裸 `unix://` |
| `CODEX_HOME` | `~/.codex` | 裸 `unix://` 时用于定位 `$CODEX_HOME/app-server-control/app-server-control.sock` |
| `CODEX_LEASH_THREADS_PATH` | `~/.cache/codex-leash/threads.json` | 线程映射持久化文件路径覆盖（多会话隔离时建议分别指定） |

## 验证脚本（`package.json`）

| 命令 | 作用 | 是否依赖本机已登录的真实 `codex` |
| --- | --- | --- |
| `bun run check` | TypeScript 严格类型检查（`tsc --noEmit`） | 否 |
| `bun test` | 全量单元测试（基于 `tests/fixtures/fake-app-server.ts`） | 否 |
| `bun run gen-protocol` | 从本机 `codex` 重新生成 `./src/generated` 协议类型 | 是 |
| `bun run smoke-stdio` | 真机 `codex app-server` stdio 握手、stdout 纯净与干净退出冒烟 | 是 |
| `bun run smoke-work` | 真机 `codex_work` 两轮复用与 `codex_reset` 冒烟 | 是（含模型 API 往返） |
| `bun run smoke-unix` | 真机 `--listen unix://...` 控制套接字握手与回收冒烟 | 是 |
| `bun run smoke-ws` | 真机 `--listen ws://127.0.0.1:4500` 握手与回收冒烟 | 是 |
| `bun run verify-ws` | 验证外部 `CODEX_ENDPOINT` 连通性并打印 `codex --remote` 监工步骤 | 是（需先启动外部服务端） |

## 已知限制

- `ws://` 传输在 Codex 上游仍标注为 experimental and unsupported。
- Codex 服务端不保证未使用的线程在进程重启后存活；桥接层会在 `thread/resume` 失败时自动降级重建新线程。
- 85%–95%+ 的 Prompt 缓存命中率依赖线程复用语义，属于设计目标而非协议保证。
- `ThreadStore` 采用单进程整文件原子重写；多桥接进程共享同一 `threads.json` 时遵循最后写入生效（last-write-wins），建议按会话设置 `CODEX_LEASH_THREADS_PATH`。
- `grantRoot` 在上游协议中标注为 UNSTABLE；该字段为空时按“写入位于线程工作区内”放行。
- `effort` 采用字符串透传而非运行时查询 `model/list`，非法值由服务端返回错误并经 `isError: true` 透传。

## 相关文档

- [发行说明（v0.1.0 中英双语）](docs/releases/v0.1.0.md)
- [项目定位与运行边界](docs/design/overview.md)
- [核心模块设计](docs/design/modules.md)
- [验收标准](docs/design/acceptance.md)
- [里程碑与验收计划](docs/plan/roadmap.md)
- [进度记录](docs/progress/progress.md)
- 架构决策记录：[0001](docs/decisions/0001-bun-typescript-runtime.md) · [0002](docs/decisions/0002-project-naming.md) · [0003](docs/decisions/0003-mcp-sdk-package.md) · [0004](docs/decisions/0004-division-of-labor.md)
