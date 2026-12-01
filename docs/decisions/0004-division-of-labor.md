# 0004 — 分工调整：Codex 承担功能级开发

- 状态：已确认（2026-12-01，M1 实现中途用户指令）
- 影响范围：overview.md 核心问题 1、modules.md MCP 注入文案、`src/prompts.ts` 全部派工文案与对应测试

## 决策

1. `codex_work` 的定位由“仅执行已定位好的精确局部修改”调整为“承担明确目标的功能级开发或修改”：Codex 可在派定范围内自主探索与实现，不再要求调用方预先给出文件与行号；亦可负责规划，并与 MCP 调用方迭代协同——分工不再以“谁规划、谁执行”划分，而以“目标 + 边界 + 验收”约束协作。
2. 防跑偏边界保留：派工必须带具体目标与边界（范围提示、禁止边界、验收命令），无目标、无边界的开放式全仓排查（如“帮我找一下哪里有 bug”）仍不派给 `codex_work`；`allowed_files` 仍作为范围约束机制。
3. 缓存与输出铁律不变：同模块复用 `feature_tag`；仅切换全新模块或上下文过长时调用 `codex_reset`；Codex 只回修改摘要、变更文件与测试结果。
4. MCP 面板文案（`instructions` 与全部工具/字段 `description`）与派工 prompt 统一使用英文：模型侧统一语言，兼顾指令遵循与 token 效率。
5. 配套 skill（英文）作为可选增强：`skills/codex-worker/SKILL.md` 面向愿意安装 skill 的上游编排器，解释 MCP 原生注入规则背后的原因（feature_tag 与缓存的关系、effort 档位选择、reset 时机、审批拒绝后的处置）。MCP 原生注入仍是主通道——不装 skill 的客户端零配置可用。

## 背景

M1 文案落库前的三视角验证中，用户明确修正分工定位：“Codex 可以负责某一个功能的开发，而不是变成单纯只改具体位置”。本决策同步改写 modules.md 与 overview.md 的对应表述，`src/prompts.ts` 与测试随新文案落库。

修订记录：2026-12-01 M1 收尾时用户追加两条指令——Codex 可负责规划并与调用方协同、prompt 使用英文——第 1、4 条据此扩展，modules.md / overview.md / `src/prompts.ts` 已同步。
