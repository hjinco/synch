import { describe, expect, it } from "bun:test";

import {
  evaluateVaultPasswordRules,
  validateVaultPassword,
} from "./password-policy";

describe("vault password policy", () => {
  it("accepts long passphrases", () => {
    expect(validateVaultPassword("correct horse battery staple")).toEqual({ ok: true });
  });

  it("accepts passphrases at the minimum length", () => {
    expect(validateVaultPassword("twelve chars")).toEqual({ ok: true });
  });

  it("rejects short passwords", () => {
    expect(validateVaultPassword("short word")).toMatchObject({
      ok: false,
      code: "min_length",
      count: 12,
    });
  });

  it("rejects leading and trailing spaces", () => {
    expect(validateVaultPassword(" correct horse battery staple")).toMatchObject({
      ok: false,
      code: "outer_spaces",
    });
  });

  it("rejects common weak passwords even when decorated", () => {
    for (const password of [
      "vault-password",
      "obsidian-vault",
      "obsidian-vault-password",
      "password1234567890",
    ]) {
      expect(validateVaultPassword(password)).toMatchObject({
        ok: false,
        code: "too_weak",
      });
    }
  });

  it("rejects repeated characters and simple sequences", () => {
    expect(validateVaultPassword("aaaaaaaaaaaa")).toMatchObject({
      ok: false,
      code: "repeated_character",
    });
    expect(validateVaultPassword("abcdefghijkl")).toMatchObject({
      ok: false,
      code: "simple_sequence",
    });
  });

  it("evaluates all seven rules individually for live checklists", () => {
    const emptyRules = evaluateVaultPasswordRules("");
    expect(emptyRules.map((rule) => rule.code)).toEqual([
      "required",
      "outer_spaces",
      "min_length",
      "max_length",
      "too_weak",
      "repeated_character",
      "simple_sequence",
    ]);
    expect(emptyRules.every((rule) => !rule.passed)).toBe(true);

    const validRules = evaluateVaultPasswordRules("cedar-river-49-lamp");
    expect(validRules.every((rule) => rule.passed)).toBe(true);

    const byCode = (password: string) =>
      Object.fromEntries(
        evaluateVaultPasswordRules(password).map((rule) => [rule.code, rule.passed]),
      );

    expect(byCode(" cedar-river-49-lamp")).toMatchObject({
      required: true,
      outer_spaces: false,
      min_length: true,
    });
    expect(byCode("short")).toMatchObject({
      required: true,
      outer_spaces: true,
      min_length: false,
      max_length: true,
    });
    expect(byCode("a".repeat(257))).toMatchObject({
      min_length: true,
      max_length: false,
      repeated_character: false,
    });
    expect(byCode("obsidian-vault-password")).toMatchObject({
      min_length: true,
      too_weak: false,
      repeated_character: true,
      simple_sequence: true,
    });
    expect(byCode("abcdefghijkl")).toMatchObject({
      min_length: true,
      too_weak: true,
      repeated_character: true,
      simple_sequence: false,
    });
  });
});
