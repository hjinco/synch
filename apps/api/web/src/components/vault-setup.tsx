import { ArrowUpRight, Download01 } from "@untitledui/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { typeClass } from "@/lib/size-context";
import type { Translator } from "../lib/i18n";

export function VaultSetup({
  t,
  email,
  vaultName,
}: {
  t: Translator<"vaults">;
  email: string;
  vaultName?: string;
}) {
  const connecting = vaultName !== undefined;

  const steps = [
    t("emptyGuideInstallBody"),
    t("setupSignIn", { email }),
    connecting ? t("setupConnectBody", { name: vaultName }) : t("setupCreateBody"),
  ];

  return (
    <section aria-label={t("setupSteps")} className="grid gap-5">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <Button
          variant={connecting ? "primary" : "tertiary"}
          leadingIcon={Download01}
          asChild
        >
          <a
            href="https://community.obsidian.md/plugins/synch"
            target="_blank"
            rel="noreferrer"
          >
            {t("setupInstall")}
          </a>
        </Button>
        <Button variant="tertiary" trailingIcon={ArrowUpRight} asChild>
          <a href="obsidian://synch-device-login">{t("setupInstalled")}</a>
        </Button>
      </div>
      <ol className="list-decimal space-y-2 ps-5 marker:text-muted-foreground">
        {steps.map((step) => (
          <li key={step} className={cn(typeClass("body", "compact"), "ps-1 wrap-anywhere")}>
            {step}
          </li>
        ))}
      </ol>
    </section>
  );
}
