import { expect, it } from "bun:test";
import { RemoteVaultInputError, validateCreateInput } from "./input";

it.each([
  ["  ", "short", "name_required"],
  ["Notes", "short", "invalid_password"],
  ["Notes", "correct horse battery staple", "password_mismatch"],
])("validates %s and its password in display order (case %#)", (name, password, kind) => {
  expect(() => validateCreateInput({ name, password, confirmPassword: "different" })).toThrow(
    expect.objectContaining({
      name: RemoteVaultInputError.name,
      failure: expect.objectContaining({ kind }),
    }),
  );
});
