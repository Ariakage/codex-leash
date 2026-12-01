import { describe, expect, test } from "bun:test";

describe("baseline", () => {
  test("test runner is wired", () => {
    expect(true).toBe(true);
  });
});
