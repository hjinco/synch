import { Copy01, DotsHorizontal, Key01, Trash01 } from "@untitledui/icons";
import { DropdownMenu, DropdownContent, DropdownTrigger } from "./ui/dropdown";
import { Button } from "./ui/button";
import { MenuItem } from "./ui/menu-item";
import type { Translator } from "../lib/i18n";

export function VaultActions({
  name,
  t,
  disabled,
  onCopyId,
  onChangePassword,
  onDelete,
}: {
  name: string;
  t: Translator<"vaults">;
  disabled: boolean;
  onCopyId: () => void;
  onChangePassword?: () => void;
  onDelete: () => void;
}) {
  return (
    <DropdownMenu disabled={disabled}>
      <DropdownTrigger
        disabled={disabled}
        render={
          <Button
            variant="ghost"
            size="icon-compact"
            aria-label={t("vaultActions", { name })}
            aria-disabled={disabled}
          />
        }
      >
        <DotsHorizontal aria-hidden="true" />
      </DropdownTrigger>
      <DropdownContent align="end" className="w-max min-w-36 max-w-[var(--available-width)]">
        <MenuItem
          index={0}
          icon={Copy01}
          label={t("copyVaultId")}
          onSelect={onCopyId}
          disabled={disabled}
        />
        {onChangePassword && (
          <MenuItem
            index={1}
            icon={Key01}
            label={t("changePassword")}
            onSelect={onChangePassword}
            disabled={disabled}
          />
        )}
        <MenuItem
          index={onChangePassword ? 2 : 1}
          icon={Trash01}
          label={t("delete")}
          destructive
          onSelect={onDelete}
          disabled={disabled}
        />
      </DropdownContent>
    </DropdownMenu>
  );
}
