const MIN_VAULT_PASSWORD_LENGTH = 12;
const MAX_VAULT_PASSWORD_LENGTH = 256;

const COMMON_WEAK_PASSWORDS = new Set([
  "123456",
  "123456789",
  "1234567890",
  "password",
  "password1",
  "password123",
  "qwerty",
  "qwerty123",
  "letmein",
  "admin",
  "welcome",
  "iloveyou",
  "vault",
  "vaultpassword",
  "synch",
  "synchpassword",
  "obsidian",
  "obsidianvault",
  "obsidianvaultpassword",
  "synchvaultpassword",
]);

const WEAK_PASSWORD_TOKENS = [
  "password",
  "qwerty",
  "letmein",
  "admin",
  "welcome",
  "iloveyou",
  "vault",
  "synch",
  "obsidian",
];

export type VaultPasswordRuleCode =
  | "required"
  | "outer_spaces"
  | "min_length"
  | "max_length"
  | "too_weak"
  | "repeated_character"
  | "simple_sequence";

export interface VaultPasswordRuleCheck {
  code: VaultPasswordRuleCode;
  passed: boolean;
  count?: number;
  message: string;
}

export type VaultPasswordValidation =
  | { ok: true }
  | {
      ok: false;
      code: VaultPasswordRuleCode;
      count?: number;
      message: string;
    };

export function evaluateVaultPasswordRules(password: string): VaultPasswordRuleCheck[] {
  const nonEmpty = password.length > 0;
  return [
    {
      code: "required",
      passed: nonEmpty,
      message: "Password is required.",
    },
    {
      code: "outer_spaces",
      passed: nonEmpty && password === password.trim(),
      message: "Password cannot start or end with spaces.",
    },
    {
      code: "min_length",
      passed: password.length >= MIN_VAULT_PASSWORD_LENGTH,
      count: MIN_VAULT_PASSWORD_LENGTH,
      message: `Password must be at least ${MIN_VAULT_PASSWORD_LENGTH} characters.`,
    },
    {
      code: "max_length",
      passed: nonEmpty && password.length <= MAX_VAULT_PASSWORD_LENGTH,
      count: MAX_VAULT_PASSWORD_LENGTH,
      message: `Password must be ${MAX_VAULT_PASSWORD_LENGTH} characters or fewer.`,
    },
    {
      code: "too_weak",
      passed: nonEmpty && !isCommonWeakPassword(password),
      message: "Password is too easy to guess. Use a longer passphrase.",
    },
    {
      code: "repeated_character",
      passed: nonEmpty && !isSingleCharacterRepeated(password),
      message: "Password cannot be one repeated character.",
    },
    {
      code: "simple_sequence",
      passed: nonEmpty && !isSimpleSequence(password),
      message: "Password cannot be a simple sequence.",
    },
  ];
}

export function validateVaultPassword(password: string): VaultPasswordValidation {
  const failed = evaluateVaultPasswordRules(password).find((rule) => !rule.passed);
  if (!failed) {
    return { ok: true };
  }

  return {
    ok: false,
    code: failed.code,
    ...(failed.count !== undefined ? { count: failed.count } : {}),
    message: failed.message,
  };
}

function isSingleCharacterRepeated(value: string): boolean {
  return new Set(value.toLowerCase()).size === 1;
}

function isCommonWeakPassword(value: string): boolean {
  let compactLower = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (COMMON_WEAK_PASSWORDS.has(compactLower)) {
    return true;
  }

  for (const token of WEAK_PASSWORD_TOKENS) {
    compactLower = compactLower.split(token).join("");
  }

  return compactLower === "" || /^[0-9]+$/.test(compactLower);
}

function isSimpleSequence(value: string): boolean {
  if (!/^[a-z]+$/i.test(value) && !/^[0-9]+$/.test(value)) {
    return false;
  }

  const lower = value.toLowerCase();
  const direction = lower.charCodeAt(1) - lower.charCodeAt(0);
  if (direction !== 1 && direction !== -1) {
    return false;
  }

  for (let index = 1; index < lower.length; index += 1) {
    if (lower.charCodeAt(index) - lower.charCodeAt(index - 1) !== direction) {
      return false;
    }
  }

  return true;
}
