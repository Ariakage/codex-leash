# codex-leash — 验收标准

状态：自动化验收全部通过，仅第 3 条交互终端视觉观察待人工确认（2026-12-03 M6 验收 sweep：第 1、2、4、5、6 条与第 3 条 `smoke-ws`/`verify-ws` 均已实测通过；第 3 条 `codex --remote` 实时 TUI 视图按 [roadmap.md](../plan/roadmap.md) 第 3 层手动层规定留待人工终端观察确认，详见 [progress.md](../progress/progress.md)）。

1. 运行 `bun run src/index.ts` 可正常启动 MCP Server 并响应 `tools/list`。
2. 连续两次使用相同 `cwd` 与 `feature_tag` 调用 `codex_work`：第一次走 `thread/start`，第二次走 `thread/resume` 且返回 `reused: true`。
3. 配置 `CODEX_ENDPOINT=ws://127.0.0.1:4500` 时，能成功连接外部 `codex app-server`（服务端以 `--listen ws://127.0.0.1:4500` 启动；官方将 ws 传输标注为 experimental），且另一终端运行 `codex --remote ws://127.0.0.1:4500` 可实时看到执行过程。
4. 遇到工作区内命令审批请求时能自动放行不卡死；遇到越界高危操作能安全拒绝并返回清晰提示。

5. `initialize` 响应与 `tools/list` 返回中可观察到注入的调度规范：`instructions` 文案与 `codex_work` 各字段 `description` 均来自 `src/prompts.ts`。
6. 调用 `codex_reset` 后，同一 `cwd` + `feature_tag` 的下一次 `codex_work` 走 `thread/start` 新线程且返回 `reused: false`。

修订记录：2026-12-01 随路线图评审，第 5 条由“新增建议（可删）”转正，新增第 6 条（codex_reset 此前无任何验收覆盖）；条目编号被 `docs/plan/roadmap.md` 硬引用，修订时保持编号稳定。
