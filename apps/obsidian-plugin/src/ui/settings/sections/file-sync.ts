import type { App, SettingDefinitionRender } from "obsidian";
import { t } from "../../../i18n";
import { FolderSelectionModal } from "../modals";
import type { RefreshSettings } from "./shared";

interface FolderRule {
  prefix: "excluded" | "hiddenFolders";
  folders: string[];
  load: () => string[] | Promise<string[]>;
  update: (paths: string[]) => Promise<void>;
}

export function folderRuleItems(
  app: App,
  refresh: RefreshSettings,
  { prefix, folders, load, update }: FolderRule,
): SettingDefinitionRender[] {
  const header = t(`${prefix}.header`);

  async function save(paths: string[]): Promise<void> {
    await update(paths);
    refresh();
  }

  async function manage(): Promise<void> {
    const availableFolders = await load();
    new FolderSelectionModal(app, {
      availableFolders,
      initialSelection: folders,
      onSubmit: save,
      labels: {
        header,
        selectHint: t(`${prefix}.selectHint`),
        availableEmpty: t(`${prefix}.availableEmpty`),
        inherited: (parent) => t(`${prefix}.inherited`, { parent }),
      },
    }).open();
  }

  const items: SettingDefinitionRender[] = [{
    name: header,
    render(setting) {
      setting.setDesc(folders.length
        ? t(`${prefix}.count`, { count: folders.length })
        : t(`${prefix}.none`));
      setting.addButton(button => button.setButtonText(t("manage")).onClick(manage));
    },
  }];

  for (const folder of folders) {
    items.push({
      name: folder,
      searchable: false,
      render(setting) {
        setting.setDesc(t(`${prefix}.folderDesc`));
        setting.addButton(button => button
          .setButtonText(t(`${prefix}.remove`))
          .onClick(() => save(folders.filter(value => value !== folder))));
      },
    });
  }
  return items;
}
