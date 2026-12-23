export type VaultPasswordRuleCode = "required" | "outer_spaces" | "min_length" | "max_length" | "too_weak" | "repeated_character" | "simple_sequence";
export interface VaultPasswordRuleCheck {
    code: VaultPasswordRuleCode;
    passed: boolean;
    count?: number;
    message: string;
}
export type VaultPasswordValidation = {
    ok: true;
} | {
    ok: false;
    code: VaultPasswordRuleCode;
    count?: number;
    message: string;
};
export declare function evaluateVaultPasswordRules(password: string): VaultPasswordRuleCheck[];
export declare function validateVaultPassword(password: string): VaultPasswordValidation;
