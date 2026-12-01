# 0001 — 运行时、协议来源与规范注入方式

- 状态：已确认（2026-12-01 项目制定时确认，含当日补充变更）
- 影响范围：全部实现、依赖选择与上游集成方式

## 决策

1. **运行时 Bun + TypeScript，零冗余依赖**：codex-leash 是极薄桥接层，严禁重量级框架；新增依赖须解决当前明确需求并说明用途。本机已确认 Bun 1.4.5 可用。
2. **协议类型不手写**：实现前必须执行 `codex app-server generate-ts --out ./src/generated` 生成本机 codex 版本（0.171.0）的协议类型；生成物为实现期唯一权威，禁止凭记忆手写或猜测字段。已核验：该命令存在于本机 codex-cli、官方文档与 openai/codex 源码。
3. **MCP 侧用官方 TypeScript SDK**：stdout 为协议通道、日志走 stderr。候选包名待定——v1 稳定线 `@modelcontextprotocol/sdk` 与 v2 线 `@modelcontextprotocol/server`（仓库自述 2.0.0-alpha.0）分立；实现时以 npm 实际可安装的稳定版本为准（待决定）。
4. **只暴露 2 个 MCP 工具**（`codex_work` / `codex_reset`），schema 极简，压低上游上下文占用。
5. **调度规范走 MCP 原生注入，不设独立 SKILL 文件**（当日补充变更）：`McpServer` 初始化注入 ≤150 token 的 `instructions`，并以工具/字段 `description` 兜底；文案统一收敛 `src/prompts.ts`。实现零配置开箱即用，上游无需手动安装 skill。
6. **线程映射 Key 为 `normalize(cwd) + "::" + feature_tag`**，持久化于 `~/.cache/codex-leash/threads.json`；`thread/resume` 失败自动降级 `thread/start`——官方明示未使用线程不保证在重启后存活，降级路径必须存在。
7. **自动审批策略**：cwd 内常规读写与构建测试命令 `accept` 放行；越界写入与高危命令 `decline` 拒绝并向编排器报告。核验标注：协议决策词汇为 accept / acceptForSession / decline / cancel（已核验，非草案原写的 “approve”）。
8. **effort 字符串透传**（默认 `medium`）：协议无全局枚举，档位以 `model/list` 的 `supportedReasoningEfforts` 为准（文档档位 low / medium / high / Extra High / Max / Ultra）；不硬编码 “xhigh” 等未经文档确认的字面值。

## 待决定

- MCP SDK 包名与版本：已收口——选 v1 稳定线 `@modelcontextprotocol/sdk`，见决策 0003。
- `effort` 校验方式：已收口（M3/T3.3）——**纯透传**，默认 `medium` 在 MCP schema 层生效；不做 `model/list` 校验（协议中 `ReasoningEffort` 即 string，非法档位由服务端报错、经 `isError` 透传给调用方；如未来需要前置校验另立决策）。
