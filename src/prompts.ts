export const INSTRUCTIONS_MAX_CHARS = 600;

export const INSTRUCTIONS = [
  "分工铁律：编排器负责总体规划与派活；codex_work 承担明确目标的功能级开发或修改，可在派定范围内自主探索实现，无目标的全仓排查不派。",
  "缓存铁律：同一模块的开发、修 bug、补测试必须复用同一 feature_tag；仅切换全新模块或上下文过长时调用 codex_reset。",
  "派工 prompt 必须含：具体目标、相关范围（已知则给）、禁止边界、验收命令；要求 Codex 只回修改摘要、变更文件与测试结果，不写长篇解释。",
].join("\n");

export const CODEX_WORK_DESCRIPTION =
  "派给 Codex 一个明确目标的功能开发、修改或测试任务；可在派定范围内自主探索与实现。同一模块务必复用 `feature_tag` 以命中缓存。";

export const CODEX_RESET_DESCRIPTION =
  "重置线程映射：当模块任务彻底结束、或上下文过长需要清空重来时调用，删除本地映射表中的对应记录，下次 `codex_work` 将开启新线程。";

export const CODEX_WORK_FIELDS = {
  cwd: "目标项目绝对路径。",
  feature_tag: "模块/功能标识（如 `auth-fix`）。同一任务的连续修改必须传完全相同的值以复用 Codex 线程和 Prompt 缓存。",
  prompt: "任务指令，必须包含：1) 具体目标（一个功能或一处修改）2) 相关文件或模块范围（已知则提供，便于 Codex 起步）3) 禁止触碰的边界 4) 验收测试命令。",
  effort: "推理档位：样板代码/单测/小修用 `low`，常规开发用 `medium`，仅复杂算法或跨文件重构用 `high`；更高档位按模型支持透传。",
  allowed_files: "允许 Codex 修改的文件路径清单，用于限制修改范围防止跑偏。",
} as const;

export const CODEX_RESET_FIELDS = {
  cwd: CODEX_WORK_FIELDS.cwd,
  feature_tag: CODEX_WORK_FIELDS.feature_tag,
} as const;
