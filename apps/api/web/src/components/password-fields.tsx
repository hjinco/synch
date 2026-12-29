import { CheckCircle, Circle, Shield01 } from "@untitledui/icons";
import { Banner, BannerDescription } from "@/components/ui/banner";
import { cn } from "@/lib/utils";
import { typeClass } from "@/lib/size-context";
import type { Translator } from "../lib/i18n";
import type {
  VaultPasswordRuleCheck,
  VaultPasswordRuleCode,
} from "../../vendor/password-policy";

const RULE_ORDER: readonly VaultPasswordRuleCode[] = [
  "required",
  "outer_spaces",
  "min_length",
  "max_length",
  "too_weak",
  "repeated_character",
  "simple_sequence",
];

const DEFAULT_RULE_COUNTS: Partial<Record<VaultPasswordRuleCode, number>> = {
  min_length: 12,
  max_length: 256,
};

const RULE_LABELS = {
  required: "passwordRuleRequired",
  outer_spaces: "passwordRuleOuterSpaces",
  min_length: "passwordRuleMinLength",
  max_length: "passwordRuleMaxLength",
  too_weak: "passwordRuleTooWeak",
  repeated_character: "passwordRuleRepeatedCharacter",
  simple_sequence: "passwordRuleSimpleSequence",
} as const satisfies Record<VaultPasswordRuleCode, string>;

export function PasswordRulesChecklist({
  t,
  rules,
  id,
}: {
  t: Translator<"vaults">;
  rules: readonly VaultPasswordRuleCheck[] | null;
  id?: string;
}) {
  const items: readonly VaultPasswordRuleCheck[] =
    rules ??
    RULE_ORDER.map((code) => ({
      code,
      passed: false,
      ...(DEFAULT_RULE_COUNTS[code] !== undefined
        ? { count: DEFAULT_RULE_COUNTS[code] }
        : {}),
      message: "",
    }));

  return (
    <ul
      id={id}
      aria-label={t("passwordRulesLabel")}
      className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2"
    >
      {items.map((rule) => (
        <li
          key={rule.code}
          data-rule={rule.code}
          data-passed={rule.passed ? "true" : "false"}
          className="flex items-start gap-1.5"
        >
          {rule.passed ? (
            <CheckCircle
              width={14}
              height={14}
              aria-hidden="true"
              className="mt-0.5 shrink-0 text-[color:var(--success,#4ae176)]"
            />
          ) : (
            <Circle
              width={14}
              height={14}
              aria-hidden="true"
              className="mt-0.5 shrink-0 text-muted-foreground/60"
            />
          )}
          <span
            className={cn(
              typeClass("caption", "compact"),
              rule.passed ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {t(RULE_LABELS[rule.code], {
              count: rule.count ?? DEFAULT_RULE_COUNTS[rule.code] ?? "",
            })}
          </span>
        </li>
      ))}
    </ul>
  );
}

function ShieldIcon({
  size = 16,
  strokeWidth = 1.5,
  className,
}: {
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  return (
    <Shield01
      width={size}
      height={size}
      strokeWidth={strokeWidth}
      className={className}
    />
  );
}

export function PasswordRecoveryWarning({ t }: { t: Translator<"vaults"> }) {
  return (
    <Banner
      status="warning"
      contrast="high"
      size="compact"
      icon={ShieldIcon}
      role="note"
    >
      <BannerDescription>{t("passwordRecoveryWarning")}</BannerDescription>
    </Banner>
  );
}
