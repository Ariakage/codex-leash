# codex-leash — 项目定位与运行边界

状态：设计已确认（2026-12-01 用户制定项目并确认当日补充变更）；核心实现已完成（见 [progress.md](../progress/progress.md)）。协议事实已对照 OpenAI 官方 app-server 文档、openai/codex 仓库源码与本机 codex-cli 0.171.0 三路核验，与原始草案的差异就地标注。

## 定位

codex-leash（Codex 轻量 MCP 桥接与缓存调度器）是基于 Bun + TypeScript 的极薄 MCP（Model Context Protocol）桥接服务，作为外部编排器（如 Google Antigravity Harness 中的 Gemini）与 `codex app-server` 之间的中间层。

## 核心问题

1. **驯服 Codex（防跑偏）**：Codex 可承担功能级开发，亦可负责规划并与调用方迭代协同；防跑偏以“目标 + 边界 + 验收”约束，无目标的全仓漫游仍被禁止（分工调整见[决策 0004](../decisions/0004-division-of-labor.md)）。
2. **最大化 Prompt 缓存命中（85%–95%+）**：通过 `workspace + feature_tag -> thread_id` 持久化映射，自动复用 `thread/resume`，避免频繁冷启动导致缓存前缀失效。
   - 核验标注：`thread/resume` 的会话延续语义已由官方文档确认（"reopen an existing thread by id so later turn/start calls append to it"）；但 app-server 文档未直接陈述“线程复用 → Prompt 缓存命中”这一因果关系，85%–95%+ 为设计目标而非协议保证。
3. **压低 Token 与额度消耗**：
   - 极简化 MCP 工具暴露（仅 2 个核心工具），减少上游上下文占用。
   - 按任务难度透传推理档位（`effort`；协议无全局枚举，档位集合以 `model/list` 返回的 per-model `supportedReasoningEfforts` 为准，详见 modules.md）。
   - 过滤冗长的中间工具调用日志，仅向上游返回精简摘要、变更文件列表与验收结果。
   - MCP 面板文案与派工 prompt 统一英文，兼顾模型指令遵循与 token 效率（决策 0004 第 4 条）。
4. **支持实时监工**：优先支持连接已运行的本地 `codex app-server`（`unix://` 或 `ws://`），方便用户通过 Codex Desktop App 或 `codex --remote` TUI 实时查看执行进度与 diff；同时保留 `stdio` 子进程模式作为兜底。

## 运行时与语言

- Bun + TypeScript；严禁引入重量级框架，保持零冗余依赖。本机环境已确认：Bun 1.4.5、codex-cli 0.171.0。
- 协议类型来源：项目初始化前，必须先执行本机命令 `codex app-server generate-ts --out ./src/generated` 生成与当前 codex 版本严格一致的协议类型，禁止凭记忆手写或猜测字段。该命令已在本机 codex-cli 0.171.0 实测存在，并有官方文档与 openai/codex 源码双重确认（另有 `--prettier`、`--experimental` 可选项与 `generate-json-schema` 姊妹命令）；生成物与 codex 版本严格绑定。

## MCP 侧（面向上游编排器）

- 使用官方 MCP TypeScript SDK，通过 `stdio` 与上游客户端通信。stdout 为协议通道，一切日志走 stderr（单次误写 stdout 即污染 JSON-RPC 流）。
- MCP SDK 选型已收口为 v1 稳定线 `@modelcontextprotocol/sdk`（见[决策 0003](../decisions/0003-mcp-sdk-package.md)）。
- 调度规范不设独立 SKILL 文件，改为 MCP 原生自动注入（`instructions` + 工具描述兜底，文案收敛于 `src/prompts.ts`），详见 modules.md。

## Codex 侧传输

自实现 `codex app-server` JSON-RPC 客户端（JSONL 按行分帧、无 `Content-Length` 头。已核验：stdio 为 newline-delimited JSON，WebSocket 为每 text frame 一条消息）。通过环境变量 `CODEX_ENDPOINT` 选择三种模式（此为 codex-leash 自有约定，非 codex 官方变量——官方服务端用 `--listen` 标志选择传输）：

- `unix://<path>`：连接本地 Unix Domain Socket，用于直连 Desktop App 或本地常驻服务。核验标注：codex 侧 `unix://` 实为“control socket 上的 WebSocket”，裸 `unix://` 指向 `$CODEX_HOME/app-server-control/app-server-control.sock`。
- `ws://127.0.0.1:4500`：连接本地 WebSocket 监听的 `codex app-server`。核验标注：官方文档将 ws 传输标注为“experimental and unsupported”，服务端由 `--listen ws://IP:PORT` 开启。
- 未设置或 `stdio`：自动拉起并常驻一个 `codex app-server` 子进程（服务端默认 `--listen stdio://`）。

相关文档：[modules.md](modules.md)（模块设计）、[acceptance.md](acceptance.md)（验收标准）、[roadmap.md](../plan/roadmap.md)（里程碑与任务阶段）、[0001-bun-typescript-runtime.md](../decisions/0001-bun-typescript-runtime.md)（决策记录）、[progress.md](../progress/progress.md)（进度）。
