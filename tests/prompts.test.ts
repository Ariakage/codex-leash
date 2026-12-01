import { describe, expect, test } from "bun:test";
import {
  CODEX_WORK_FIELDS,
  INSTRUCTIONS,
  INSTRUCTIONS_MAX_CHARS,
} from "../src/prompts.js";

describe("prompts", () => {
  test("instructions stays within the pinned character budget proxy", () => {
    expect(INSTRUCTIONS_MAX_CHARS).toBe(600);
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(INSTRUCTIONS_MAX_CHARS);
  });

  test("required copy elements survive edits", () => {
    expect(INSTRUCTIONS).toContain("功能级开发");
    expect(INSTRUCTIONS).toContain("feature_tag");
    expect(INSTRUCTIONS).toContain("codex_reset");
    expect(INSTRUCTIONS).toContain("上下文过长");
    expect(INSTRUCTIONS).toContain("验收命令");
    expect(INSTRUCTIONS).toContain("修改摘要");
    expect(CODEX_WORK_FIELDS.prompt).toContain("具体目标");
    expect(CODEX_WORK_FIELDS.prompt).toContain("禁止触碰的边界");
    expect(CODEX_WORK_FIELDS.prompt).toContain("验收测试命令");
  });
});
