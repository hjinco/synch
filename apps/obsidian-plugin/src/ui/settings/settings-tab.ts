import { App, Plugin, PluginSettingTab, type ButtonComponent, type SettingDefinitionItem } from "obsidian";

import { ServerVersionRow } from "./server-version";
import type { SynchUiEvent } from "../ui-events";
import type { SynchSettingsController } from "./controller";
import {
  buildSynchSettingDefinitions,
  getSynchSettingControlValue,
  setSynchSettingControlValue,
  type SynchSettingControlKey,
  type SynchSettingDefinitionsHost,
} from "./setting-definitions";
import type {
  ConflictRowSettingControls,
  StorageRowSettingControls,
  SyncRowSettingControls,
} from "./sections";

export class SynchSettingTab extends PluginSettingTab {
  private signInButton: ButtonComponent | null = null;
  private syncRowControls: SyncRowSettingControls | null = null;
  private storageRowControls: StorageRowSettingControls | null = null;
  private conflictRowControls: ConflictRowSettingControls | null = null;
  private serverVersion = new ServerVersionRow();
  private showSelfHostedServerUrl: boolean | null = null;
  private isRetryingConnection = false;

  constructor(
    app: App,
    plugin: Plugin,
    private readonly controller: SynchSettingsController,
  ) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem<SynchSettingControlKey>[] {
    // Rows can disappear between renders (e.g. the sync and storage rows
    // after a vault disconnect). Drop the previous render's controls so
    // stale rows stop receiving UI events; rows still present re-register
    // their controls from their render callbacks.
    this.signInButton = null;
    this.syncRowControls?.dispose();
    this.syncRowControls = null;
    this.storageRowControls?.dispose();
    this.storageRowControls = null;
    this.conflictRowControls = null;
    return buildSynchSettingDefinitions(this.createDefinitionsHost());
  }

  getControlValue(key: string): unknown {
    return getSynchSettingControlValue(this.controller, key);
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    await setSynchSettingControlValue(this.controller, key, value);
    // Definitions derive from controller state (e.g. the vault-config sync
    // toggle reveals its per-category toggles), so re-evaluate them after
    // every control change.
    this.refresh();
  }

  refresh(): void {
    this.update();
  }

  refreshBlockedFileWarning(): void {
    this.syncRowControls?.refreshBlockedFileWarning();
  }

  /**
   * These events only affect in-place widgets (sync status, storage, path warnings).
   * When the corresponding controls are not rendered — settings closed, or
   * the section is absent — the event is dropped: the widgets read fresh
   * state on the next render, and none of these events change the setting
   * definition set, so no {@link refresh} is needed. Broad state changes
   * (auth, vault connection) flow through {@link refresh} instead.
   */
  handleUiEvent(event: SynchUiEvent): void {
    switch (event.type) {
      case "server-save-state-changed":
        this.signInButton?.setDisabled(this.controller.isChangingApiServer());
        return;
      case "sync-status-changed":
        this.syncRowControls?.refreshSyncStatus();
        return;
      case "storage-status-changed":
        this.storageRowControls?.refreshStorageStatus();
        return;
      case "blocked-file-changed":
        this.refreshBlockedFileWarning();
        return;
      case "conflict-count-changed":
        this.conflictRowControls?.refreshConflictCount();
        return;
    }
  }

  hide(): void {
    this.signInButton = null;
    this.syncRowControls?.dispose();
    this.syncRowControls = null;
    this.storageRowControls?.dispose();
    this.storageRowControls = null;
    this.conflictRowControls = null;
    this.serverVersion = new ServerVersionRow();
    super.hide();
  }

  private createDefinitionsHost(): SynchSettingDefinitionsHost {
    return {
      app: this.app,
      serverVersion: this.serverVersion,
      controller: this.controller,
      showSelfHostedServerUrl: this.showSelfHostedServerUrl,
      setShowSelfHostedServerUrl: (value) => {
        this.showSelfHostedServerUrl = value;
      },
      isRetryingConnection: this.isRetryingConnection,
      setRetryingConnection: (value) => {
        this.isRetryingConnection = value;
      },
      requestRefresh: () => this.refresh(),
      setSignInButton: (button) => { this.signInButton = button; },
      setSyncRowControls: (controls) => {
        this.syncRowControls = controls;
      },
      setStorageRowControls: (controls) => {
        this.storageRowControls = controls;
      },
      setConflictRowControls: (controls) => {
        this.conflictRowControls = controls;
      },
    };
  }
}
