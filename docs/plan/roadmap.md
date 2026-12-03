# codex-leash — 里程碑、任务阶段与验收方法

状态：M0–M5 已完成；M6 代码（T6.1）、文档（T6.2）与 T6.3 自动化验收 sweep（含 `bun run smoke-work` 真机两轮往返、stdio/ws/unix 冒烟、`verify-ws` 与 75 项单测）已全绿，仅第 3 条 `codex --remote` 交互终端人工观察待确认，详见 [progress.md](../progress/progress.md)。任务完成情况与证据记录于 progress.md；本计划可随实现修订，修订时在 progress.md 留痕。

约定基线：[overview.md](../design/overview.md)（定位与运行边界）、[modules.md](../design/modules.md)（模块设计）、[acceptance.md](../design/acceptance.md)（验收标准，第 1–6 条）、[决策 0001](../decisions/0001-bun-typescript-runtime.md)、[决策 0002](../decisions/0002-project-naming.md)。

本计划经三视角对抗评审（完整性 / 时序依赖 / 可验证性，2026-12-01）修订。评审中以本机实测确认的环境事实已吸收进任务清单：`--listen` 支持 `stdio://` / `unix://` / `ws://IP:PORT`；`codex --remote` 接受 `ws://host:port`；假 JSONL 服务器可在 `bun test` 中驱动；真实 `codex app-server` 对 stdio `initialize` 无鉴权阻断；`bun init -y` 的脚手架入口生成在根 `index.ts` 而非 `src/`。

## 贯穿约定

- 每个任务（T#）= 一个可独立验证的最小交付，完成后创建一个聚焦 commit（Conventional Commits），随后执行 `ikat sync`；适用检查未跑通时不勾销该任务。
- 常用开发与验证命令统一收敛在根目录 `package.json` 的 scripts（`bun run <script>`，AGENTS.md 验证约定）；本计划为每个验收入口指定具名 script。
- 测试重点遵循 AGENTS.md（循环结束、工具调用、失败传播与取消），各里程碑验收中均有对应具名断言，不空喊覆盖。
- 协议字段一律来自 `src/generated`，测试与实现不手写协议字段。
- 审批缺省响应：M4 安全策略落地之前，对 `item/*` 审批反向请求一律 `decline`（安全优先，禁止占位放行）；`accept` 放行路径仅存在于 M4 之后。
- 并行性：M1 与 M2 互不依赖可交错推进（M1 文件域为 `src/prompts.ts`、`src/index.ts`；M2 为 `src/codex-client.ts`、fixtures 与 smoke 脚本——M2 会改 `package.json` 挂载 script，M1 不碰，无冲突）；M3 起依赖两者，串行。

## 里程碑与任务阶段

### M0 — 骨架与决策收口

- **T0.1 SDK 选型与项目初始化**：核对 npm 实际可安装的 `@modelcontextprotocol/sdk`（v1 稳定线）与 `@modelcontextprotocol/server`（v2 线）版本，选定其一并写入决策记录 0003；`bun init` 后把入口钉到 `src/index.ts` 最小占位模块（脚手架默认生成根 `index.ts`，需显式改写）；`package.json`（`type: module`）、安装 SDK 及 schema 库（如 zod）。
- **T0.2 scripts 与检查基线**：在 `package.json` 落地基础 scripts：`start`（`bun run src/index.ts`）、`test`（`bun test`）、`check`（`bunx tsc --noEmit`）；创建 `tsconfig.json` 并引入 `typescript` devDependency——`bun test` 只转译不做类型检查，对 `src/generated` 协议契约的类型把关依赖 `check`；空测试占位可跑。
- **T0.3 协议类型生成**：执行 `codex app-server generate-ts --out ./src/generated`（本机 codex-cli 0.171.0 已实测存在），`package.json` 增加 `gen-protocol` script；生成物提交入库——钉住实现所依据的协议面，评审与测试不依赖本机 codex 版本。

里程碑验收（M0）：`bun run check` 通过（含占位入口与生成类型的类型检查）；`bun test` 空基线可跑；`bun run src/index.ts` 以占位启动、无模块解析错误；`src/generated/` 含协议类型；决策 0003 落库。

### M1 — MCP 面板（instructions + 双工具 schema）

目标：上游可见的完整 MCP 契约面，业务 handler 为占位。

- **T1.1 `src/prompts.ts`**：`instructions`（以 ≤600 字符作为 ≈150 token 上限的保守长度代理）与工具/字段 description 文案常量，文案依据 modules.md 的 MCP 原生注入一节。
- **T1.2 `src/index.ts`**：`McpServer` 初始化注入 instructions；注册 `codex_work` / `codex_reset`（schema 极简、handler 占位返回）；同时确立日志约定——一切诊断输出走 stderr，禁止裸 console 写 stdout（stdout 是协议通道）。

里程碑验收（M1）：initialize 响应可观察到 instructions；`tools/list` 返回 2 个工具且全部 description 与 `src/prompts.ts` 常量一致（断言测试）；instructions 长度受 ≤600 字符代理断言约束；对应 acceptance.md 第 1、5 条（面板层通过，业务未通）。

### M2 — app-server 客户端（stdio 子进程模式）

目标：JSONL 客户端全时序可靠，不依赖真实 codex 即可完整测试。

- **T2.1 假 app-server 测试替身**：fixtures 脚本化 JSONL 服务器（stdio），可按脚本回放 initialize / `-32001` 过载 / `item/*` 审批与流式事件 / `turn/completed`（评审已实测：此类替身可在 `bun test` 中正常驱动）。
- **T2.2 `src/codex-client.ts`**：子进程拉起与退出回收、`initialize`→`initialized` 握手、自增 `id` 与 Promise 映射、三类消息分发、`-32001` 指数退避（≤3 次）、连接生命周期/超时/取消的可观测失败出口；对 `item/*` 审批反向请求的缺省响应为 `decline`（贯穿约定）。
- **T2.3 `smoke-stdio` 冒烟脚本**：落地 `scripts/smoke-stdio.ts` 并挂载到 `package.json`（`bun run smoke-stdio`），对真实本机 `codex app-server` 子进程做 initialize 冒烟，断言 **stdout 逐行可解析为 JSON-RPC 帧**（stdout 纯净性检查）；跑前输出 codex 版本。

里程碑验收（M2）：假服务器单测覆盖——握手时序、过载重试、反向请求响应时延（以“不响应即挂死”的反例断言）、**循环结束：`turn/completed` 三态（`completed` / `interrupted` / `failed`）分别正确 resolve / reject pending promise 且映射表无悬挂**、失败传播与取消；`bun run smoke-stdio` 通过。

### M3 — 线程路由与复用

目标：`codex_work` / `codex_reset` 端到端打通，**线程复用可观察**（`reused: true` + `thread/resume` 方法序列）；Prompt 缓存命中为设计目标（overview.md 核验标注），验收不背书缓存数字。

- **T3.1 `src/thread-store.ts`**：`normalize(cwd) + "::" + feature_tag` 键、`~/.cache/codex-leash/threads.json` 落盘、孤儿清理与并发写安全；单测覆盖持久化往返与键规范化。
- **T3.2 `codex_work` 打通 + `smoke-work`**：命中走 `thread/resume` 随后 `turn/start`；resume 失败降级 `thread/start` 并更新映射；`reused` 标志；按 modules.md 汇总 agentMessage / fileChange / `turn/completed` 产出精简结果；落地 `scripts/smoke-work.ts` 挂载 `package.json`（`bun run smoke-work`），对真实子进程做一次完整往返冒烟。
- **T3.3 effort 处理收口**：透传或对照 `model/list` 校验，实现时拍板并更新决策 0001 的待决定项（或另立决策记录）。
- **T3.4 `codex_reset` 打通**：thread-store 按键删除对应记录；单测断言 reset 后下一次 `codex_work` 的方法序列回到 `thread/start` 且 `reused: false`。

里程碑验收（M3）：acceptance.md 第 2 条——假服务器断言两次同 key 调用为 `thread/start` → `thread/resume` 且第二次 `reused: true`；**假服务器断言 `turn/start` 参数携带调用方 `effort`（缺省 `medium`），T3.3 决策落地后补 invalid effort 错误路径用例（`isError: true`）**；acceptance.md 第 6 条（codex_reset 行为）；store 单测全绿；`bun run smoke-work` 通过——真实冒烟的审批预期：选用不触发审批的任务，或预期“审批被缺省 `decline`、turn 仍正常完成”，`accept` 放行路径归 M4 验收。

### M4 — 自动审批安全策略

- **T4.1 审批分发与安全策略**：`item/commandExecution/requestApproval` 与 `item/fileChange/requestApproval` 按策略自动响应——cwd 内常规读写与构建测试命令 `accept`；越界写入、高危命令（`rm -rf /`、`git push -f`、系统目录）`decline` 并在返回中报告；`allowed_files` 格式化拼入指令头部。

里程碑验收（M4）：假服务器下发各审批场景的单测——放行、拒绝、上报路径，以及反向请求未及时响应会挂死的时延断言；对应 acceptance.md 第 4 条。

### M5 — 多传输与实时监工

- **T5.1 `CODEX_ENDPOINT` 三模式 + smoke 脚本**：`unix://<path>`（control socket 上的 WebSocket）、`ws://host:port`、未设置/`stdio` 子进程兜底；端点不可达/握手失败给出清晰错误并终止（失败传播）；落地 `scripts/smoke-unix.ts` 与 `scripts/smoke-ws.ts` 挂载 `package.json`（`bun run smoke-unix` 对 `--listen unix://` 冒烟、`bun run smoke-ws` 对 `--listen ws://…` 冒烟）。
- **T5.2 实时监工 e2e 脚本**：落地 `scripts/verify-ws.ts`（`bun run verify-ws`），记录外部 `codex app-server --listen ws://127.0.0.1:4500` 启动步骤与 `codex --remote ws://127.0.0.1:4500` 的预期观察点。

里程碑验收（M5）：acceptance.md 第 3 条（ws 连接 + `codex --remote` 实时可视）；`bun run smoke-unix` 通过；端点不可达时错误清晰、无挂起（单测 + 手动各一次）。

### M6 — 加固与交付

- **T6.1 输出精简具名单测**：假服务器回放 `item/commandExecution/outputDelta` + `item/agentMessage/delta` + `turn/completed`（三态），断言 MCP 工具结果仅含修改摘要、变更文件清单与验收结果，失败映射 `isError: true`，中间 stdout / tool-call 噪音不进入返回。
- **T6.2 README 与双语发行说明**：中英一致的 Release Notes（AGENTS.md 协作约定），仓库说明与 GitHub Release 内容对齐。
- **T6.3 全量验收 sweep**：acceptance.md 第 1–6 条逐条以具名入口跑通——第 1 条 `bun run src/index.ts` + 注入断言单测、第 2 条单测 + `bun run smoke-work`、第 3 条 `bun run smoke-ws` + `bun run verify-ws`、第 4 条审批单测、第 5 条注入断言单测、第 6 条 reset 单测；证据（命令 + 关键输出摘要）记录进 progress.md。

里程碑验收（M6）：acceptance.md 第 1–6 条全绿且证据齐；文档与实现一致性按 AGENTS.md 文档级检查执行（链接、示例与事实一致性）；不在用户未要求时推送或发布。

## 验收方法

三层验证体系，所有入口收敛到 `package.json` scripts（`bun run <script>`）：

1. **单元层（默认，`bun test` 全跑）**：Bun test + 假 app-server 测试替身，覆盖握手、分发、重试、审批、线程路由、store、输出精简与循环结束；不依赖真实 codex，可在任何环境跑。断言协议消息只使用 `src/generated` 类型与字面方法名。
2. **集成冒烟层（`bun run smoke-*`）**：对真实本机 `codex app-server`（codex-cli 0.171.0）跑最短往返：`smoke-stdio`（initialize + stdout 纯净检查）、`smoke-work`（一次完整 `codex_work`）、`smoke-unix` / `smoke-ws`（两种远端传输）；跑前输出 codex 版本，依赖本机 codex 登录/鉴权状态。
3. **端到端手动层（`bun run verify-*`）**：无法全自动化的观察（如 `codex --remote` 实时视图）固化成脚本步骤 + 预期观察点，执行后人工确认并在 progress.md 记录。

### acceptance.md 条目 → 里程碑 → 方法对照

| acceptance.md 条目 | 里程碑 | 方法 |
| --- | --- | --- |
| 1. `bun run src/index.ts` 启动并响应 `tools/list` | M1 | 注入断言单测 + `bun run src/index.ts` 手动 |
| 2. 同 `cwd` + `feature_tag` 二次调用走 `thread/resume` 且 `reused: true` | M3 | 假服务器方法序列断言 + `bun run smoke-work` |
| 3. `CODEX_ENDPOINT=ws://…` 连外部服务且 `codex --remote` 实时可视 | M5 | `bun run smoke-ws` + `bun run verify-ws` 手动脚本 |
| 4. 工作区审批自动放行；越界高危自动拒绝 | M4 | 假服务器审批场景单测（含时延断言） |
| 5. instructions 与 description 注入可观察 | M1 | initialize / tools/list 响应断言 + 长度代理断言（文案来自 `src/prompts.ts`） |
| 6. `codex_reset` 后下一次同 key `codex_work` 走 `thread/start`（`reused: false`） | M3 | 假服务器方法序列断言 |

### 风险提示（实现期关注）

- ws 传输官方标注 experimental and unsupported——M5 的 ws 路径以冒烟为准，不承诺上游兼容性。
- v2 SDK（`@modelcontextprotocol/server`）处于 alpha——T0.1 选型时优先核对 npm 实际版本与安装可用性，选不稳定线需在决策 0003 说明补偿措施。
- 线程不保证跨重启存活（官方明示）——M3 的降级路径（resume 失败 → start）是硬性要求，不允许只走 happy path。
- acceptance.md 条目编号被本计划与 M6 sweep 硬引用——修订验收条目时保持编号稳定，或同步更新对照表。
