# 进度记录

当前进度与要点的滚动记录。完成阶段性任务、上下文窗口接近上限或交接会话时更新；更新时保留历史条目，最新条目置顶。

## 2026-12-01 — codex-leash 项目制定

- 已完成：设计文档落库（[overview](../design/overview.md)、[modules](../design/modules.md)、[acceptance](../design/acceptance.md)）与决策记录（[0001](../decisions/0001-bun-typescript-runtime.md)）；AGENTS.md 的 Rust 约定已替换为 Bun + TypeScript 约定；独立 SKILL.md 方案已按用户补充变更改为 MCP 原生注入（`src/prompts.ts`）。
- 已核验：codex app-server 协议事实（OpenAI 官方文档 + openai/codex 仓库 + 本机 codex-cli 0.171.0 三路对照）——`generate-ts` 子命令、JSONL 分帧、`initialize` 握手、`-32001` 过载码、`thread/start`/`thread/resume`/`turn/start` 方法名、`accept`/`decline` 审批词汇、per-model effort 档位；MCP SDK 官方支持 Bun，v1/v2 包名分立。
- 待办：实现未开始；`justfile` 未建；MCP SDK 包名版本待定；`effort` 是否运行时校验待定。
- 已拍板：项目名全部统一为 codex-leash，与仓库目录名一致（决策记录 [0002](../decisions/0002-project-naming.md)）。
- 关键文件：`docs/design/`、`docs/decisions/0001-bun-typescript-runtime.md`、`AGENTS.md`。

## 2026-12-01 — 文档组织约定

- 已完成：AGENTS.md 制定并提交（c62b12e `docs(agents): add agent collaboration conventions`）；`.ikat/` 索引建立，条目 1/1 fresh。
- 已完成：补充文档组织约定——设定文档入 `docs/`、按分类子文件夹组织、进度记录于 `docs/progress/`；本条目随该约定一并提交。
- 待办：仓库尚无源代码与 `justfile`；`docs/` 分类子文件夹（如 `design/`、`decisions/`）待首份设定文档出现时建立。
- 关键文件：`AGENTS.md`（协作约定）、`.ikat/digest.md`（结构索引，本地生成不入库）。
