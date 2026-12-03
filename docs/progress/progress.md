# 进度记录

当前进度与要点的滚动记录。完成阶段性任务、上下文窗口接近上限或交接会话时更新；更新时保留历史条目，最新条目置顶。

## 2026-12-03 — M6 代码与文档交付完成，全量验收 sweep 部分受阻待复核

- 已完成：
  - T6.1 输出精简加固与具名单测（`8e40ed4`——[src/index.ts](../../src/index.ts) 新增 `createTurnCollector` 订阅 `item/started` / `item/completed` / `item/agentMessage/delta` 并按 `turnId` 收敛，`summarizeTurn` 优先提取 `final_answer` 过滤 `commentary` 并兼容 `turn/completed` 的 `itemsView: "notLoaded"` 回落，`finally` 中释放监听器防泄漏；[src/codex-client.ts](../../src/codex-client.ts) 新增 `formatTurnError` 精简收敛 `failed`/`interrupted` 错误信息；新增 [tests/output-reduction.test.ts](../../tests/output-reduction.test.ts) 5 个端到端用例，覆盖 `item/commandExecution/outputDelta` + `item/agentMessage/delta` + `turn/completed` 三态、`isError: true` 映射与 stdout/tool-call/reasoning/diff/commentary 噪音过滤）。
  - T6.2 README 与双语发行说明（`01fe23f`——新增 [README.md](../../README.md) 与中英一致的 [v0.1.0 发行说明](../releases/v0.1.0.md)，同步 [package.json](../../package.json) / [src/index.ts](../../src/index.ts) / [src/codex-client.ts](../../src/codex-client.ts) 版本号为 `0.1.0`，对齐 [overview.md](../design/overview.md) 与 [modules.md](../design/modules.md) 状态与 `changed_files` 描述；修复本文件两条历史断链）。
- T6.3 全量验收 sweep 实测证据：
  - 静态检查与全量单测（含 `CODEX_ENDPOINT=ws://127.0.0.1:9999` 环境变量污染测试）：`bun run check` 通过；`bun test` **75 pass / 0 fail / 271 expect()**（覆盖 9 个测试文件）。
  - acceptance 第 1、5 条：`bun run src/index.ts` 真实子进程 stdio MCP 探针通过——`stderr` 仅输出 `codex-leash MCP server running on stdio`、`client.getInstructions() === INSTRUCTIONS`（`INSTRUCTIONS_MATCH: true`）、`tools/list` 返回 `codex_reset,codex_work`、关闭后干净退出；配合 `tests/mcp-surface.test.ts` 与 `tests/prompts.test.ts` 全绿。
  - acceptance 第 2 条（部分受阻）：`tests/codex-work.test.ts`（`thread/start` → `thread/resume`、`reused: true`、降级、effort 透传）及 `tests/output-reduction.test.ts` 全绿；**真实 `bun run smoke-work` 在本机当前环境下受阻未能跑通**——`codex app-server` 成功完成 `initialize` 与 `thread/start` 后在等待模型回合结束时超时（90s+ / 300s `turn/completed not received`），独立 `codex exec` 诊断显示本机当前配置为 `model: opencode-go/deepseek-v4.1-flash`（`provider: openai`）且对外 HTTPS 触发 `LibreSSL SSL_connect: SSL_ERROR_SYSCALL`（曾于 M3 `730f81c` 在可用网络环境下实测 PASS，本次代码改动后尚未能复跑真机 LLM 回合）。
  - acceptance 第 3 条（自动探活通过，人工观察待确认）：`bun run smoke-ws` PASS（`codex-cli 0.171.0`，`ws://127.0.0.1:4500` 握手、平台 `unix/macos`、SIGTERM 干净退出）；`bun run smoke-unix` PASS；`bun run verify-ws` 无服务时干净 exit=1 并打印启动指引，接入真实 `codex app-server --listen ws://127.0.0.1:4500` 后输出 `VERIFY-WS PASS`；其中 `codex --remote ws://127.0.0.1:4500` 需人工在独立终端结合可用模型回合实时查看，未自动化替代。
  - acceptance 第 4 条：`tests/approval-policy.test.ts`（19 用例）与 `tests/codex-work.test.ts` 审批放行/拒绝/时延用例全绿。
  - acceptance 第 6 条：`tests/codex-work.test.ts` `codex_reset` 用例全绿（reset 后恢复 `thread/start` 且 `reused: false`）。
  - 文档一致性：全仓 13 个 Markdown 文件相对链接检查 0 断链。
- 未验证范围与待办：在网络与模型配置可用的环境中补跑一次 `bun run smoke-work` 并人工在终端执行 `codex --remote ws://127.0.0.1:4500` 实时观察后，即可将 M6 与 acceptance 第 2、3 条正式收口（暂未创建 git tag 或 GitHub Release）。
- 关键文件：[src/index.ts](../../src/index.ts)、[src/codex-client.ts](../../src/codex-client.ts)、[tests/output-reduction.test.ts](../../tests/output-reduction.test.ts)、[README.md](../../README.md)、[docs/releases/v0.1.0.md](../releases/v0.1.0.md)。

## 2026-12-02 — M5 完成：多传输与实时监工

- 已完成：T5.1 传输抽象与 `CODEX_ENDPOINT` 三模式（e72c80e——`src/codex-client.ts`：`StdioChildTransport` 完整保留 M2–M4 行为零回归，`WebSocketTransport` 原生 `ws://` + `ws+unix://`，裸 `unix://` 映射 `$CODEX_HOME` 默认控制套接字；`resolveEndpoint` 拒绝不支持 scheme 与含空白路径）；T5.2 冒烟与 recipe（ab8df90——`smoke-unix`/`smoke-ws` 真机 PASS，`verify-ws` 按 scheme 分支指引并拒绝空/stdio 值）。
- 对抗评审吸收：三视角 15 项（4 major）全部修复——smoke 失败路径 `process.exit` 跳过 finally **泄漏真机 app-server 并毒化后续运行**（评审实测两个孤儿进程，改 SmokeFailure 模式全路径回收）；finally 的 exit 等待在已退出子进程上**永久挂起**（settled 判定 + 探针发现 Bun 存活期 `exitCode` 为 undefined/null 差异）；导出 `CODEX_ENDPOINT` 会把 stdio 测试套件静默改道（harness 钉死 `endpoint: "stdio"`，污染探针实测全绿）；另修 start 回滚、ws close 等待真实关闭、开放超时可配并补两个边界测试（静默 TCP、请求中途强停）。
- 验收证据（实跑全绿）：`bun run check` 通过；`bun test` 70 pass / 232 expects，**含 `CODEX_ENDPOINT` 污染场景同样全绿**；`bun run smoke-unix` 与 `bun run smoke-ws` 真机 PASS（SIGTERM 干净退出判定诚实化、零孤儿进程）；`verify-ws` 无服务器时干净失败并给启动指引。
- 待办：M6（加固与交付：输出精简审计、README 与双语发行说明、全量验收 sweep）可起跑。
- 关键文件：`src/codex-client.ts`、`tests/codex-ws.test.ts`、`scripts/smoke-unix.ts`、`scripts/smoke-ws.ts`、`scripts/verify-ws.ts`。

## 2026-12-02 — M4 完成：自动审批安全策略

- 已完成：T4.1 审批安全策略（a9bc0eb——[approval-policy.ts](../../src/approval-policy.ts)：段级 shell 解析 + 全 token 扫描，拒绝清单见 [modules.md](../design/modules.md)；19 个单测含全部绕过回归）；接线（425106f——按 threadId 的引用计数审批上下文、`declined_approvals` 上报、遗留 v1 审批保守拒绝、无策略方法回 JSON-RPC 错误不挂死）。
- 对抗评审吸收：三视角 21 项（1 blocker + 9 major）全部修复——绕过猎捕实证的每个逃逸路径（`bun test && rm -rf /`、`env sudo`、`bash -c` 载荷、`echo > /etc/passwd`、`git -C` 前缀、`+refspec`、`find -delete`、`xargs`、`cd` 逃逸、引号/`~`/变量路径）都改成了段级规则 + 钉死的回归测试；不可检视审批（writeStdin/humanCommand/无命令）保守拒绝；符号链接根 realpath 感知；同键并发上下文引用计数化；拒绝路径补时延断言；modules.md 三处同步（策略清单、`declined_approvals` 输出字段、决策词汇含 `applyNetworkPolicyAmendment`）。
- 验收证据（实跑全绿）：`bun run check` 通过；`bun test` 60 pass / 212 expects——放行、拒绝+上报、fileChange 双向、未知请求不挂死、双向时延断言全覆盖（acceptance.md 第 4 条由假服务器场景端到端覆盖）。
- 待办：M5（多传输与实时监工：CODEX_ENDPOINT 三模式 + smoke-unix/smoke-ws）可起跑。
- 关键文件：`src/approval-policy.ts`、`src/index.ts`、`tests/approval-policy.test.ts`、`tests/codex-work.test.ts`、`tests/fixtures/fake-app-server.ts`。

## 2026-12-02 — M3 完成：线程路由与复用

- 已完成：T3.1 thread-store（3842563）；T3.2/3.3/3.4 端到端打通（acf2c2a——`codex_work` 复用/降级/effort 透传/精简汇总、`codex_reset`、单飞懒客户端 + 失败回收 + teardown、[决策 0001](../decisions/0001-bun-typescript-runtime.md) 待决定清零）；T3.3 的 `smoke-work` 真机往返（57842c4）。
- 验收证据（实跑全绿）：`bun run check` 通过；`bun test` 37 pass / 111 expects（连续多轮稳定）；`bun run smoke-work` 对真实 codex-cli 0.171.0 两轮真 turn **PASS**（fresh thread + summary="ok" → `reused: true` 同线程 → reset 落库）。
- 对抗评审吸收：三视角 19 项发现全部修复——懒客户端无单飞（并发冷启动各拉一个 app-server 子进程且泄漏，探针实证）、握手失败不回收半启动子进程、无 teardown（现 `server.close()` 会回收子进程）、`fileChange` 按 `status==="completed"` 过滤（declined 补丁不再计入变更清单，探针实证）、`thread/start` 响应校验、resume 降级 stderr 追踪、fixture 协议字面量改为生成联合真值、文档四处一致性（cwd 钉定、`CODEX_LEASH_THREADS_PATH`、状态行、store 单进程说明）。
- 集成事实（已入 [modules.md](../design/modules.md) 与 [SKILL.md](../../skills/codex-worker/SKILL.md)）：v1 SDK `callTool` 默认 60s 超时会掐断真实 turn——上游须调至 ≥300s，且 options 是第三参数。
- 待办：M4（自动审批安全策略）可起跑；M5/M6 未动。
- 关键文件：`src/thread-store.ts`、`src/index.ts`、`tests/codex-work.test.ts`、`scripts/smoke-work.ts`。

## 2026-12-01 — M2 完成：app-server 客户端

- 已完成：T2.1 假服务器测试替身（7b65cb8，`tests/fixtures/fake-app-server.ts`——步骤绑定 `after` 触发方法、dump 落盘）；T2.2 客户端（5701985，`src/codex-client.ts`——握手/分发/过载退避/三态循环结束/缺省 decline/全路径可观测失败出口）；T2.3 真机冒烟（c1c8c1f，`scripts/smoke-stdio.ts` 挂 `bun run smoke-stdio`）。
- 对抗评审吸收：三视角 23 项发现（1 blocker + 6 major）全部修复并补测试——turn/start 失败立即取消完成等待（原先挂满 300s）、子进程退出以真实死因中止在途 turn、畸形 turn/completed 帧走 onFramingError 不炸宿主、close 幂等且不挂死、stdin EPIPE 可观测、handleServerRequest 返回 undefined 兜底为 result:null、监听器异常隔离、smoke 的 exit code 与 SIGKILL backstop 真断言、codex 缺失 fail-fast、initialized 通知改为响应后发送。
- 验收证据（本机实跑）：`bun run check` 通过；`bun test` 21 pass / 57 expects 连续两轮全绿；`bun run smoke-stdio` 对真实 codex-cli 0.171.0 PASS（initialize ok / stdout 纯净 / clean exit code=0）；实测冷启动 initialize 延迟 2.8–3.8s，30s 轮询上限约 8 倍余量。
- 调试期抓到的协议事实：真实 app-server 的 initialize 响应与通知可能同批到达（sendTurn 必须先订阅后发）；`ClientInfo.title` 必填可空；`UserInput` 文本项必带 `text_elements`；`ReasoningEffort` 即 string（透传设计成立）。
- 配套交付：`skills/codex-worker/SKILL.md`（英文，决策 0004 第 5 条）——MCP 原生注入为主通道，skill 为可选增强。
- 待办：M3（线程路由与复用）可起跑；effort 校验方式仍待 T3.3。
- 关键文件：`src/codex-client.ts`、`tests/fixtures/fake-app-server.ts`、`tests/codex-client.test.ts`、`scripts/smoke-stdio.ts`、`skills/codex-worker/SKILL.md`。

## 2026-12-01 — M1 追加修订：协同规划与英文文案

- 已拍板（用户指令，扩展决策 [0004](../decisions/0004-division-of-labor.md)）：Codex 可负责规划并与 MCP 调用方迭代协同，分工以“目标 + 边界 + 验收”约束；MCP 面板文案与派工 prompt 统一英文。
- 已完成：`src/prompts.ts` 全量英文重写（c03218c）——instructions 540 字符（英文 ≈135 token，贴合 150 token 预算本意）+ 双工具与字段描述，含 "Write task prompts in English" 规则；modules.md 引用文案改为与代码逐字一致的英文，overview.md 核心问题 1/3 同步；测试改钉英文关键元素。
- 验收证据：`bun run check` 通过；`bun test` 6 pass / 26 expects 全绿。
- 关键文件：`src/prompts.ts`、`tests/prompts.test.ts`、`docs/decisions/0004-division-of-labor.md`、`docs/design/modules.md`、`docs/design/overview.md`。

## 2026-12-01 — M1 完成：MCP 面板

- 已完成：T1.1 文案常量（`src/prompts.ts`：三铁律 instructions ≤600 字符代理 + 双工具与字段描述，d79e3b3）；T1.2 MCP 面板（`src/index.ts`：McpServer instructions 注入、`codex_work`/`codex_reset` 注册、effort 默认 medium 落在 schema 层、占位 handler 返回 `isError`、`import.meta.main` 才挂 stdio，4695d64）。
- 分工修正（用户指令，决策 [0004](../decisions/0004-division-of-labor.md)，c559075）：`codex_work` 由“仅手术刀”调整为可承担功能级开发（派定范围内自主探索实现），防跑偏边界与缓存/输出铁律保留；overview/modules 文案同步改写。
- 验收证据（本机实跑全绿）：`bun run check` 通过；`bun test` 6 pass / 26 expects；三视角验证含**进程级 stdio 实探两轮复跑通过**——initialize 响应 instructions 与常量逐字一致、tools/list 双工具与全部字段描述齐全、stdout 纯 JSON-RPC、就绪日志仅在 stderr、exit 0 无挂起。评审三条 minor 全部吸收（恢复 `codex_reset` 具体触发条件、测试钉住预算与关键文案、effort 默认值入 schema）。
- 待办：M2（app-server 客户端）可起跑；effort 校验方式仍待 T3.3 拍板。
- 关键文件：`src/prompts.ts`、`src/index.ts`、`tests/prompts.test.ts`、`tests/mcp-surface.test.ts`、`docs/decisions/0004-division-of-labor.md`。

## 2026-12-01 — M0 完成：骨架与决策收口

- 已完成：T0.1 SDK 选型与初始化（ff9d327，决策 [0003](../decisions/0003-mcp-sdk-package.md)：选 `@modelcontextprotocol/sdk@1.32.2`——v2 2.4.0 整包无 instructions 入口，隔离实测出局）；T0.2 类型检查与测试基线（32bfb6d：`start` / `test` / `check=tsc --noEmit` + tsconfig strict + `@types/bun`）；T0.3 协议类型生成入库（ff0395c：`bun run gen-protocol`，codex-cli 0.171.0，798 个类型文件含 `v2/`）。
- 验收证据（2026-12-01 本机实跑，全绿）：`bun run check` 通过（strict tsc 覆盖生成类型全集）；`bun test` 1 pass / 0 fail；`bun run src/index.ts` 占位启动 exit 0（输出走 stderr）；`src/generated/` 含 `thread/start`、`thread/resume`、`turn/start` 与 `ExecCommand`/`ApplyPatch` 审批类型，无需 `--experimental`。
- 探针修正记录：设计阶段“v2 处于 alpha”按 npm 实况修正（2.4.0 已稳定），但 v2 因缺 instructions 出局，稳定性不再是理由——见 0003。
- 待办：M1（MCP 面板）与 M2（app-server 客户端）可并行起跑；effort 校验方式待定（T3.3）。
- 关键文件：`package.json`、`tsconfig.json`、`src/index.ts`、`src/generated/`、`docs/decisions/0003-mcp-sdk-package.md`。

## 2026-12-01 — 验证入口改用 Bun 脚本

- 已拍板：全线使用 Bun，不引入 `just`/justfile——验收入口统一为 `package.json` scripts（`bun run <script>`：`start` / `test` / `check` / `gen-protocol` / `smoke-*` / `verify-*`）。
- 已完成：AGENTS.md 验证约定改写；[roadmap](../plan/roadmap.md) 全部 `just xxx` 入口改为 `bun run xxx`，冒烟与手动脚本落位 `scripts/*.ts` 并挂载 `package.json`。
- 说明：历史进度条目中的 `justfile` 字样按时间线保留（当时的真实记录），由本条目作废。
- 关键文件：`AGENTS.md`、`docs/plan/roadmap.md`。

## 2026-12-01 — 里程碑与验收方法制定

- 已完成：[roadmap](../plan/roadmap.md) 落库——M0–M6 里程碑、任务阶段（每任务一提交）与三层验收方法（假服务器单测 / `just smoke-*` 真实冒烟 / `just verify-*` 手动）及 acceptance 条目对照表；[acceptance](../design/acceptance.md) 第 5 条转正、新增第 6 条（codex_reset）。
- 已评审：三视角对抗评审（完整性 / 时序依赖 / 可验证性）共 13 项发现全部吸收——codex_reset 补实现任务（T3.4）、smoke recipe 补归属（T2.3/T3.2/T5.1）、M0 入口占位（bun init 实测生成根 `index.ts`）、`check` 具名为 `tsc --noEmit`、stdout 纯净断言、`turn/completed` 三态循环结束断言、effort 透传断言、instructions 长度代理断言、M3 目标措辞改为线程复用。
- 已核验（评审实测）：`--listen` 支持 stdio/unix/ws；`codex --remote` 接受 `ws://host:port`；假 JSONL 服务器可在 `bun test` 中驱动；真实 app-server 对 stdio initialize 无鉴权阻断。
- 待办：实现未开始；T0.1 SDK 选型待核对 npm 实际版本。
- 关键文件：`docs/plan/roadmap.md`、`docs/design/acceptance.md`。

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
