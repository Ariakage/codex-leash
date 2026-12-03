# codex-leash — 核心模块设计

状态：设计已确认；M0–M5 与 M6 输出精简已实现（见 `docs/progress/`），实测核验项就地标注。方法名与字段已对照 OpenAI 官方文档核验。实现期以 `codex app-server generate-ts` 的生成物（`src/generated/`）为唯一权威。

## `src/codex-client.ts` — app-server 客户端

### 生命周期与握手

- 建立连接后先发送 `initialize` 请求（`clientInfo: { name, title?, version }` 与 `capabilities`），收到响应后发送无 `id` 的 `initialized` 通知，之后才允许发送业务请求。服务端对抢先请求报 `Not initialized`、对重复 `initialize` 报 `Already initialized`（已核验）。
- 维护自增请求 `id` 与 Promise 回调映射表。
- 处理服务端过载错误码 `-32001`（`"Server overloaded; retry later."`，已核验），实现指数退避重试，最多 3 次（官方建议 backoff 加 jitter）。

### 三类消息分发

- **客户端请求响应**（带 `id` 且命中本地 pending 表）：resolve/reject 对应 Promise。
- **服务端通知**（无 `id`）：`item/started` 与 `item/completed`（completed 为权威状态）、`item/agentMessage/delta`（含 `final_answer` 阶段）、`item/commandExecution/outputDelta` 等流式事件与 `turn/completed`（status 为 `completed` / `interrupted` / `failed`）。收集最终回复文本、fileChange 变更路径（`changes[].path`）与错误状态，丢弃中间冗长的 stdout / tool-call 噪音（已核验）。
- **服务端反向请求**（带 `id` 且含 `method`）：`item/commandExecution/requestApproval` 与 `item/fileChange/requestApproval` 等审批请求，必须自动响应 `{ id, result }` 防止进程挂起。

### 自动审批安全策略

- 工作区（`cwd`）内的常规读写与构建测试命令（如 `cargo test`、`bun test`、`zig build`、`pytest` 等）：自动放行（`accept`）。
- 越界写入或高危命令：自动拒绝（`decline`），并以 `declined_approvals`（`{method, reason}` 数组，仅在存在拒绝时出现）随 `codex_work` 成功载荷向编排器报告。命令按 shell 段（`&&`/`||`/`;`/`|`/换行）逐段、全 token 扫描，拒绝清单：
  - `sudo`（任意位置，含 `env sudo`、绝对路径形态）与 `su -c`/`-l`/`root`；
  - 强制推送：`git push` 的 `-f`/`--force*` 标志或 `+refspec`（兼容 `git -C`/`--git-dir` 前缀）；
  - 递归强删（`rm` 的 `-r`+`-f` 组合）：根目标（`/`、`~`、`~/*`、`*`、`$HOME`、`${HOME}`）、`~` 前缀与变量路径、引号/反引号剥离后的越界绝对路径、含 `..` 的越界相对路径；
  - 解释器载荷：`bash`/`sh`/`zsh`/`dash`/`ksh`/`python(3)`/`perl`/`ruby`/`node`/`osascript` 携带 `-c`/`-e`（代码不可检视）；
  - 批量删除原语：任意位置的 `-delete`（find）、`xargs` 搭配写动词；
  - `mkfs*`；写动词（`rm`/`mv`/`cp`/`chmod`/`chown`/`touch`/`tee`/`ln`/`mkdir`/`rmdir`/`install`/`truncate`/`shred`/`dd`）命中系统目录（`/etc`、`/usr`、`/bin`、`/sbin`、`/System`、`/Library`、`/private/etc`）或 `/dev/` 磁盘节点（`sd`/`disk`/`rdisk`/`nvme`/`loop`；`/dev/null` 等不受影响）；
  - 目录逃逸：段首 `cd` 指向工作区外；重定向（`>`/`>>`）指向系统目录、磁盘节点或工作区外（含非写动词头部如 `echo`）；
  - 不可检视的审批（`kind` 非 `command` 或命令缺失）：保守拒绝。
- 命令审批的 `cwd` 字段越界同样拒绝；`allowed_files` 格式化拼入指令头部。
- 遗留 v1 审批类型（`applyPatchApproval`/`execCommandApproval`）保守拒绝并报告；`item/permissions/requestApproval`、`item/tool/requestUserInput`、`mcpServer/elicitation/request`、`item/tool/call`、`account/chatgptAuthTokens/refresh`、`attestation/generate` 暂无策略——以 JSON-RPC 错误应答，避免服务端挂起。
- 核验标注：协议决策词汇为 `accept` / `acceptForSession` / `decline` / `cancel`，命令审批另有 `acceptWithExecpolicyAmendment` 与 `applyNetworkPolicyAmendment` 两个结构化变体（见 `src/generated/v2/CommandExecutionApprovalDecision.ts`）——不是原始草案所写的 “approve”。放行用 `accept`，拒绝用 `decline`。`grantRoot` 上游标注 UNSTABLE——为空按“写入在线程 cwd 内”放行，字段稳定后复访。

## `src/thread-store.ts` — 缓存与线程路由表

- 本地维护轻量 JSON 持久化文件（默认 `~/.cache/codex-leash/threads.json`，可用环境变量 `CODEX_LEASH_THREADS_PATH` 覆盖；实现按单进程整文件重写——多进程共享同一文件时为最后写入者生效，多会话场景请各自指定路径）。
- 数据结构：以 `normalize(cwd) + "::" + feature_tag` 为 Key，记录 `{ threadId, createdAt, lastUsedAt, turnCount }`。
- 路由逻辑：
  - 命中已有 `threadId`：调用 `thread/resume`（参数 `threadId`）恢复会话，随后发送 `turn/start`（参数含 `threadId`、`input: [{ "type": "text", "text": prompt }]`、`effort`，已核验）。`cwd` 不随 turn 重复发送——它在 `thread/start` 时钉定并由 `resume` 保留，而映射键 `normalize(cwd)` 保证了同一键下目录一致。
  - `thread/resume` 因服务端线程过期/不存在而报错：自动降级为 `thread/start` 新建线程并更新映射表。核验标注：官方明示 “An unused thread is not guaranteed to survive restart.”，该降级路径必须存在。
  - 未命中：调用 `thread/start` 并落盘保存 `threadId`。

## `src/index.ts` — MCP 工具与原生规范注入

仅向上游暴露 2 个工具，schema 保持极简。调度规范不设独立 SKILL 文件，按以下两层 MCP 原生自动注入（文案统一收敛在 `src/prompts.ts`，方便后续微调提示词）：

1. **`McpServer` 初始化时注入 `instructions`**（控制在 150 token 以内，避免污染上游上下文）：
   - 分工铁律：Codex 可承担功能级开发，亦可负责规划并与调用方迭代协同；派工以“目标 + 边界 + 验收”约束，无目标、无边界的开放式全仓排查（如“帮我找一下哪里有 bug”）仍不派给 `codex_work`（分工调整与修订见决策 0004）。
   - 缓存铁律：同一模块的开发、修 bug、补测试必须复用完全相同的 `feature_tag` 以保持缓存命中；仅在切换全新模块或上下文过长时调用 `codex_reset`。
   - 派工与输出约束：`prompt` 必须以英文书写，含具体目标、相关范围（已知则给）、禁止边界与验收命令；要求 Codex 只返回修改摘要、变更文件与测试结果，不要长篇解释。
2. **工具与参数 `description` 强约束兜底**（防部分 MCP 客户端不读取 `instructions`）：
   - Tool `description`：“Dispatch a feature-level development, fix, or test task to Codex; it may plan and explore within the dispatched bounds and collaborate with the caller. Reuse the same feature_tag within a module to hit the prompt cache.”
   - `feature_tag`：“Module/feature tag (e.g. `auth-fix`). Pass the exact same value for consecutive work to reuse the Codex thread and prompt cache.”
   - `prompt`：“Task instructions in English, covering: 1) the concrete goal (a feature or a single change), 2) known relevant files or module scope, 3) boundaries not to touch, 4) acceptance test commands.”
   - `effort`：“Reasoning effort: low for boilerplate, unit tests, or small fixes; medium for regular development; high for complex algorithms or cross-file refactors; higher tiers pass through as supported.”
   - `allowed_files`：“List of file paths Codex may modify, bounding the change scope to prevent drift.”

### `codex_work`（核心派活工具）

- 输入参数：
  - `cwd` (string, required)：目标项目绝对路径。
  - `feature_tag` (string, required)：功能/模块标签（如 `"auth-refactor"`），用于稳定命中同一个 Codex 线程与 Prompt 缓存。
  - `prompt` (string, required)：派工任务指令，**必须使用英文**（功能级开发或单点修改均可，可含规划与协同；分工定位见决策 0004）。
  - `effort` (string, optional, default `"medium"`)：推理档位。
  - `allowed_files` (string[], optional)：允许修改的文件范围提示，格式化后拼入本轮指令头部约束 Codex。
- effort 核验标注：协议没有全局固定枚举；`model/list` 返回 per-model `supportedReasoningEfforts`，文档档位为 low / medium / high / Extra High / Max / Ultra（“xhigh” 字面值未见于任何已核验文档）。因此 `effort` 设计为字符串透传而非硬编码枚举，天然覆盖当前与未来的全部档位；如需校验，运行时对照 `model/list`。
- 输出内容（严格精简）：
  - `thread_id` 与本次是否命中已有线程（`reused: boolean`）。
  - Codex 的最终修改摘要（Markdown）。
  - 变更文件清单（取已完成 `fileChange` 项的 `changes[].path`；拒绝或失败的补丁不计入）。
  - 若失败，返回精简错误原因（MCP 工具错误以 `isError: true` 标记，已核验 SDK 行为）；审批拒绝不改成败——以 `declined_approvals`（`{method, reason}` 数组，仅在存在拒绝时出现）随成功载荷上报。
  - 核验标注（M3 实测）：上游 MCP 客户端需显式调大请求超时——v1 SDK 默认 60s 会掐断真实 turn，建议 ≥300s；且 `callTool(params, resultSchema?, options?)` 中超时在第三参数 `options`。

### `codex_reset`（重置线程工具）

- 输入参数：`cwd` (string, required)、`feature_tag` (string, required)。
- 作用：当某个模块任务彻底结束、或上下文过长需要清空重来时，删除本地映射表中的对应记录，下次 `codex_work` 将开启新线程。
