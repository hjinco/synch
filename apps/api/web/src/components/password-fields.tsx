import { useState, type ComponentProps } from "react";
import { CheckCircle, Circle, Eye, EyeOff, Shield01 } from "@untitledui/icons";
import { Banner, BannerDescription } from "@/components/ui/banner";
import { Input } from "@/components/ui/input";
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

export function PasswordInput({
  t,
  className,
  disabled,
  ...props
}: Omit<ComponentProps<typeof Input>, "type"> & {
  t: Translator<"vaults">;
}) {
  const [visible, setVisible] = useState(false);

  return (
    <div className="relative w-full min-w-0">
      <Input
        {...props}
        type={visible ? "text" : "password"}
        disabled={disabled}
        className={cn("pr-9", className)}
      />
      <button
        type="button"
        disabled={disabled}
        aria-label={t(visible ? "hidePassword" : "showPassword")}
        aria-pressed={visible}
        onClick={() => setVisible((current) => !current)}
        className={cn(
          "absolute inset-y-0 right-0 flex w-9 cursor-pointer items-center justify-center rounded-r-md text-muted-foreground outline-none transition-colors duration-80",
          "hover:text-foreground focus-visible:ring-1 focus-visible:ring-[color:var(--focus-ring,#6B97FF)]",
          "disabled:pointer-events-none disabled:opacity-50",
          visible && "text-foreground",
        )}
      >
        {visible ? (
          <EyeOff width={16} height={16} aria-hidden="true" />
        ) : (
          <Eye width={16} height={16} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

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

export function SoloPasswordWarning({ t }: { t: Translator<"vaults"> }) {
  return (
    <Banner
      status="warning"
      contrast="high"
      size="compact"
      icon={ShieldIcon}
      role="note"
    >
      <BannerDescription>{t("soloPasswordWarning")}</BannerDescription>
    </Banner>
  );
}
