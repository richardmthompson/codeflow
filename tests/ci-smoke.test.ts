import { test, expect } from "bun:test";
test("deliberate failure to verify CI gate blocks merge", () => {
  expect(1).toBe(2);
});
