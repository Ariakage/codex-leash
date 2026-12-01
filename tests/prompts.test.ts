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
    expect(INSTRUCTIONS).toContain("feature_tag");
    expect(INSTRUCTIONS).toContain("codex_reset");
    expect(INSTRUCTIONS).toContain("too long");
    expect(INSTRUCTIONS).toContain("in English");
    expect(INSTRUCTIONS).toContain("change summary");
    expect(CODEX_WORK_FIELDS.prompt).toContain("in English");
    expect(CODEX_WORK_FIELDS.prompt).toContain("the concrete goal");
    expect(CODEX_WORK_FIELDS.prompt).toContain("boundaries not to touch");
    expect(CODEX_WORK_FIELDS.prompt).toContain("acceptance test commands");
  });
});
