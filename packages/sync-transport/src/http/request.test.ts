import { expect, it } from "bun:test";
import { createApiRequestError } from "./request";

it.each([
  [{ message: " detail ", error: "reason", code: "other" }, " detail ", "reason"],
  [{ message: " ", error: "reason", code: "other" }, "reason", "reason"],
  [{ message: 1, error: " ", code: "other" }, "fallback", "other"],
  [null, "fallback", "http_403"],
] as const)("preserves API error field precedence for %j", (json, message, code) => {
  const error = createApiRequestError({ status: 403, json }, "fallback");
  expect(error).toMatchObject({ status: 403, message, code });
});
