# 0003 — MCP SDK 选型：@modelcontextprotocol/sdk（v1 稳定线）

- 状态：已确认（2026-12-01，M0 / T0.1 实现时拍板）
- 影响范围：全部 MCP 面板实现与 `src/index.ts` 的 API 形态

## 决策

选定 `@modelcontextprotocol/sdk@1.32.2`（v1 稳定线），弃用 `@modelcontextprotocol/server@2.4.0`（v2 线）。

## 证据（2026-12-01 隔离目录实测，两候选各装一次）

- 两个候选在 npm 均有稳定发布：`@modelcontextprotocol/sdk` latest 1.32.2（node ≥ 18，peerDeps `zod ^3.25 || ^4.0` 与 `@cfworker/json-schema ^4.1.1`）；`@modelcontextprotocol/server` latest 2.4.0（node ≥ 20）。设计阶段“v2 处于 alpha”的判断基于 openai 仓库 main 分支快照（2.0.0-alpha.0），已被 npm 实况修正——v2 并非因稳定性出局。
- **决定性差异**：MCP 原生注入的第一层（`McpServer` 初始化注入 `instructions`，决策 0001 第 5 条与 modules.md 均依赖）只有 v1 支持——v1.32.2 的 `McpServer` options 含 `instructions`，最小服务面（`McpServer` + instructions + `registerTool` + `StdioServerTransport`）在 strict `tsc --noEmit` 下通过；v2.4.0 的 `McpServer` 构造参数不含 `instructions`（TS2353 报错），且对整个包（`.d.ts` / js / json / md 全量 grep）零处出现该字段，无替代入口。
- v1 与 zod 4.6.7 兼容（peer 范围含 `^4.0`，探针以 zod@4 根导入通过类型检查）。

## 已确认的 v1 API 形态（探针实证，写代码时以此为准）

- 导入路径：`@modelcontextprotocol/sdk/server/mcp.js` 与 `@modelcontextprotocol/sdk/server/stdio.js`。
- `registerTool` 的 `inputSchema` 为 ZodRawShape（`{ 字段: z.string() }` 形式的平面对象，非 `z.object`）。

## 备注

- 选稳定线，无需补偿措施（roadmap T0.1 的风险条款不触发）。
- 若未来 v2 暴露 instructions 等价入口，可另立决策记录再评估迁移。
