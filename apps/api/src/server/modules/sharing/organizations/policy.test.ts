import { expect, it } from "vitest";
import { memberChangeDecision } from "./policy";

it.each([
  ["owner", "owner", true, "remove", "owner_protected"],
  ["owner", "owner", true, "role", "owner_protected"],
  ["owner", "admin", false, "role", "allow"],
  ["admin", "member", false, "role", "forbidden"],
  ["admin", "admin", false, "remove", "forbidden"],
  ["admin", "member", false, "remove", "allow"],
  ["member", "member", false, "remove", "forbidden"],
  ["member", "member", true, "remove", "allow"],
  ["admin", "admin", true, "remove", "allow"],
] as const)("%s acting on %s (self=%s, %s) gives %s", (actor, target, self, change, expected) => {
  expect(memberChangeDecision(actor, target, self, change)).toBe(expected);
});
