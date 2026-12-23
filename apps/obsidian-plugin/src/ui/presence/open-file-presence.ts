import type { Plugin } from "obsidian";

import type { PresenceSelection } from "@synch/sync-runtime";
import {
  collectOpenMarkdownPresencePaths,
  collectActiveMarkdownPresenceFile,
  type MarkdownPresenceView,
  type PresenceWorkspace,
} from "./open-paths";
import {
  colorForPresenceId,
  labelTextColorForPresenceId,
  peersOnPath,
  presencePeerFromSelection,
  presencePeerLabel,
  selectionColorForPresenceId,
  type PresencePeer,
} from "./presence-codec";
import {
  applyRemotePresence,
  createSynchPresenceEditorExtension,
  getMarkdownEditorView,
  type RemotePresenceCaret,
  type RemotePresenceSelection,
} from "./presence-editor";
import type { PresenceRelay, PresenceUpdatedPush } from "./presence-relay";

const PUBLISH_THROTTLE_MS = 400;

export interface SynchPresenceHost {
  hasAuthenticatedSession(): boolean;
  hasConnectedRemoteVault(): boolean;
  getPresenceEntryIds(paths: readonly string[]): Promise<Array<string | null>>;
  getPresencePath(entryId: string): Promise<string | null>;
  setPresenceWatch(entryIds: string[] | null): void;
  updatePresence(entryId: string, selection: PresenceSelection): void;
  clearPresence(): void;
  setPresenceRelay(relay: PresenceRelay | null): void;
}

export class SynchOpenFilePresence implements PresenceRelay {
  private readonly roster = new Map<string, PresencePeer>();
  private publishTimer: number | null = null;
  private publishGeneration = 0;
  private activeEntryId: string | null = null;
  private watchRefresh: Promise<void> | null = null;
  private watchDirty = false;
  private rosterGeneration = 0;
  private watchedEntryIds = new Set<string>();
  private readonly peerRequestTokens = new Map<string, { token: symbol; entryId: string }>();
  private started = false;

  constructor(
    private readonly plugin: Plugin,
    private readonly host: SynchPresenceHost,
  ) {}

  initialize(): void {
    this.host.setPresenceRelay(this);
    this.plugin.registerEditorExtension(
      createSynchPresenceEditorExtension(() => {
        this.handleLocalPresenceChange();
      }),
    );
    this.plugin.registerDomEvent(window, "blur", () => {
      this.handleLocalPresenceChange();
    });
    this.plugin.registerDomEvent(window, "focus", () => {
      this.handleLocalPresenceChange();
    });
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("layout-change", () => {
        this.handleWorkspaceChange();
      }),
    );
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("file-open", () => {
        this.handleWorkspaceChange();
      }),
    );
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("active-leaf-change", () => {
        this.handleWorkspaceChange();
      }),
    );
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("editor-change", () => {
        this.schedulePublish();
      }),
    );
    this.plugin.register(() => {
      this.host.setPresenceRelay(null);
      this.stop();
    });
    void this.syncSession();
  }

  onUpdated(update: PresenceUpdatedPush): void {
    const token = Symbol();
    this.peerRequestTokens.set(update.presenceId, {
      token,
      entryId: update.entryId,
    });
    void this.storePeer(update, this.rosterGeneration, token);
  }

  onCleared(presenceId: string): void {
    this.peerRequestTokens.delete(presenceId);
    this.roster.delete(presenceId);
    this.render();
  }

  onAvailabilityChanged(enabled: boolean): void {
    if (enabled) {
      void this.publishNow();
      return;
    }

    this.invalidateRoster();
    this.render();
  }

  onReset(): void {
    this.invalidateRoster();
    this.render();
  }

  async syncSession(): Promise<void> {
    if (this.shouldRun()) {
      if (this.started) {
        // Sync progress can assign IDs to open files. Refresh their watches
        // without reannouncing presence for every progress notification.
        await this.syncPresenceWatch();
        return;
      }
      this.started = true;
      this.handleWorkspaceChange();
      return;
    }

    this.stop();
  }

  private handleLocalPresenceChange(): void {
    this.publishGeneration += 1;
    this.schedulePublish();
  }

  private handleWorkspaceChange(): void {
    this.publishGeneration += 1;
    this.render();
    this.schedulePublish();
    void this.syncPresenceWatch();
  }

  private syncPresenceWatch(): Promise<void> {
    this.watchDirty = true;
    if (this.watchRefresh) return this.watchRefresh;

    // Merge notifications in this turn. If anything changes during the read,
    // discard its result and collect the latest open paths once more.
    const refresh: Promise<void> = Promise.resolve().then(async () => {
      try {
        while (
          this.watchRefresh === refresh &&
          this.watchDirty &&
          this.started &&
          this.shouldRun()
        ) {
          this.watchDirty = false;
          const workspace = this.plugin.app.workspace as unknown as PresenceWorkspace;
          const paths = collectOpenMarkdownPresencePaths(workspace);
          const ids = paths.length ? await this.host.getPresenceEntryIds(paths) : [];
          if (this.watchRefresh !== refresh || !this.shouldRun()) return;
          if (this.watchDirty) continue;
          this.applyPresenceWatch(ids);
          // Open paths are active-first, including a null slot for an
          // unsynced file. Updating other panes does not move our cursor.
          const activeId = ids[0] ?? null;
          if (this.activeEntryId !== activeId) {
            this.activeEntryId = activeId;
            this.publishGeneration += 1;
            this.schedulePublish();
          }
        }
      } finally {
        if (this.watchRefresh === refresh) this.watchRefresh = null;
      }
    });
    this.watchRefresh = refresh;
    return refresh;
  }

  private shouldRun(): boolean {
    return this.host.hasAuthenticatedSession() && this.host.hasConnectedRemoteVault();
  }

  private cancelScheduledPublish(): void {
    if (this.publishTimer !== null) {
      window.clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
  }

  private schedulePublish(): void {
    if (!this.started || !this.shouldRun()) return;
    this.cancelScheduledPublish();
    this.publishTimer = window.setTimeout(() => {
      this.publishTimer = null;
      void this.publishNow();
    }, PUBLISH_THROTTLE_MS);
  }

  private async publishNow(): Promise<void> {
    if (!this.started || !this.shouldRun()) {
      return;
    }
    this.cancelScheduledPublish();
    const generation = this.publishGeneration + 1;
    this.publishGeneration = generation;
    const update = await this.buildPresenceUpdate();
    if (generation !== this.publishGeneration || !this.started || !this.shouldRun()) {
      return;
    }
    try {
      if (update) {
        const changed = this.applyPresenceWatch([update.entryId, ...this.watchedEntryIds]);
        if (changed || this.activeEntryId !== update.entryId) {
          // The active file can acquire an ID already watched in another pane.
          // An older lookup must not overwrite the new active ID.
          void this.syncPresenceWatch();
        }
        this.host.updatePresence(update.entryId, update.selection);
        this.activeEntryId = update.entryId;
      } else {
        this.host.clearPresence();
      }
    } catch {
      // Keep sync running even if a presence publish fails.
    }
  }

  private stop(): void {
    this.publishGeneration += 1;
    this.watchRefresh = null;
    this.watchDirty = false;
    this.activeEntryId = null;
    this.cancelScheduledPublish();
    if (this.started) {
      this.started = false;
      this.publishEmpty();
      this.host.setPresenceWatch(null);
    }
    this.watchedEntryIds.clear();
    this.invalidateRoster();
    this.clearUi();
  }

  private publishEmpty(): void {
    if (!this.canPublishPresence()) {
      return;
    }
    try {
      this.host.clearPresence();
    } catch {
      // Disconnect will still clear this session on the server.
    }
  }

  private async buildPresenceUpdate(): Promise<{
    entryId: string;
    selection: PresenceSelection;
  } | null> {
    if (!this.canPublishPresence()) {
      return null;
    }
    const file = collectActiveMarkdownPresenceFile(
      this.plugin.app.workspace as unknown as PresenceWorkspace,
    );
    if (!file) {
      return null;
    }

    const [entryId] = await this.host.getPresenceEntryIds([file.path]);
    if (!entryId) {
      return null;
    }

    return {
      entryId,
      selection: file.selection,
    };
  }

  private canPublishPresence(): boolean {
    return this.host.hasAuthenticatedSession();
  }

  private applyPresenceWatch(entryIds: Array<string | null>): boolean {
    const next = new Set<string>();
    for (const entryId of entryIds) {
      const id = entryId?.trim();
      if (id) next.add(id);
      if (next.size === 100) break;
    }
    const ids = [...next];
    const changed =
      next.size !== this.watchedEntryIds.size || ids.some((id) => !this.watchedEntryIds.has(id));
    if (changed) {
      this.watchedEntryIds = next;
      for (const [presenceId, peer] of this.roster) {
        if (!next.has(peer.entryId)) {
          this.roster.delete(presenceId);
        }
      }
      for (const [presenceId, request] of this.peerRequestTokens) {
        if (!next.has(request.entryId)) {
          this.peerRequestTokens.delete(presenceId);
        }
      }
      this.render();
    }
    // Rust deduplicates successful sends and retries a failed watch on the next refresh.
    this.host.setPresenceWatch(ids);
    return changed;
  }

  private invalidateRoster(): void {
    this.rosterGeneration += 1;
    this.peerRequestTokens.clear();
    this.roster.clear();
  }

  private async storePeer(
    update: PresenceUpdatedPush,
    rosterGeneration: number,
    token: symbol,
  ): Promise<void> {
    const path = await this.host.getPresencePath(update.entryId);
    if (
      rosterGeneration !== this.rosterGeneration ||
      this.peerRequestTokens.get(update.presenceId)?.token !== token
    )
      return;
    this.peerRequestTokens.delete(update.presenceId);
    if (!path || !this.started || !this.shouldRun() || !this.watchedEntryIds.has(update.entryId)) {
      return;
    }

    this.roster.set(
      update.presenceId,
      presencePeerFromSelection(
        {
          presenceId: update.presenceId,
          entryId: update.entryId,
          userId: update.userId,
          displayName: update.displayName,
        },
        update.selection,
        path,
      ),
    );
    this.render();
  }

  private render(): void {
    if (!this.shouldRun()) {
      this.clearUi();
      return;
    }

    this.syncPresenceDecorations();
  }

  private syncPresenceDecorations(): void {
    for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as unknown as MarkdownPresenceView;
      const path = view.file?.path;
      const editorView = getMarkdownEditorView(view);
      if (!path || !editorView) {
        continue;
      }
      const carets: RemotePresenceCaret[] = [];
      const selections: RemotePresenceSelection[] = [];
      const peers = peersOnPath(this.roster.values(), path);
      for (const peer of peers) {
        const position = peer.selection.head;
        const color = colorForPresenceId(peer.presenceId);
        carets.push({
          presenceId: peer.presenceId,
          label: presencePeerLabel(peer),
          color,
          textColor: labelTextColorForPresenceId(peer.presenceId),
          line: position.line,
          ch: position.ch,
        });
        selections.push({
          presenceId: peer.presenceId,
          color: selectionColorForPresenceId(peer.presenceId),
          selection: peer.selection,
        });
      }
      applyRemotePresence(editorView, carets, selections);
    }
  }

  private clearUi(): void {
    for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view as unknown as MarkdownPresenceView;
      const editorView = getMarkdownEditorView(view);
      if (editorView) {
        applyRemotePresence(editorView, [], []);
      }
    }
  }
}
