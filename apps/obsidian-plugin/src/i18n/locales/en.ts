export const en = {
  "vault.choose": "Choose a vault",
  "vault.yourVaults": "Your vaults",
  "vault.sharedWithYou": "Shared with you",
  "vault.allVaults": "All vaults",
  "vault.accessApproved": "Access approved. Set your own password to connect.",
  "vault.copyCode": "Copy code",
  "vault.codeCopied": "Verification code copied to clipboard.",
  "vault.codeCopyFailed": "Could not copy verification code.",
  "vault.checkApproval": "Check approval",
  "vault.requestHelp": "Need a new request?",
  "vault.invitedNeedsEmpty":
    "Invited vaults can only connect to an empty local vault. Create a new Obsidian vault, enable Synch there, and connect again.",
  "vault.nonEmptyPersonalWarning":
    "This local vault already contains files. When sync starts, local files will merge with remote files. Create a backup of your local vault before connecting.",
  "vault.nonEmptyPersonalConfirm":
    "I have backed up my vault and understand local and remote files will merge",
  "vault.saveAndConnect": "Save password and connect",
  "sharing.organization": "Organization",
  "sharing.title": "Vault sharing",
  "sharing.connectToSetUp":
    "Use Connect vault to request encryption key approval and set up your password.",
  "sharing.loading": "Loading vaults…",
  "sharing.noVaults":
    "No vaults available. Accept an organization invitation in your browser, then refresh.",
  "sharing.accessNeeded": "Key approval needed",
  "sharing.connected": "Connected on this device",
  "sharing.notConnected": "Not connected on this device",
  "sharing.unavailable": "Sharing is not available for this vault.",
  "sharing.noRequests": "No pending key requests",
  "sharing.organizations": "Manage organizations",
  "sharing.refresh": "Refresh",
  "sharing.suspended":
    "Shared sync requires an active Plus subscription. Self-hosted sharing is included.",
  "sharing.setup": "Set up access",
  "sharing.requestHelp":
    "Request approval from a vault administrator. Return to this device to finish.",
  "sharing.request": "Request approval",
  "sharing.yourCode":
    "Share this full verification code with your administrator through a separate trusted channel.",
  "sharing.waiting": "Waiting for administrator approval.",
  "sharing.restartHelp":
    "If this request was made on another device, return there or replace it with a new request here.",
  "sharing.restart": "Replace request",
  "sharing.approveHelp":
    "Enter the full verification code received from this person through a separate trusted channel. Approval shares retained history too.",
  "sharing.connectFirst": "Connect this vault with your own password before approving access.",
  "sharing.code": "Recipient verification code",
  "sharing.approve": "Approve",
  "sharing.approved": ({ member, vault }: { member: string; vault: string }) =>
    `Approved ${member}'s access to "${vault}".`,
  "sharing.setPassword": "Set my vault password",
  "sharing.save": "Save",
  "sharing.accountChanged": "Your account or server changed. Reopen this window.",
  "sharing.upgradeTitle": "Share this vault with Sync Plus",
  "sharing.upgradeBody":
    "Invite teammates to collaborate on end-to-end encrypted vaults with Sync Plus.",
  "sharing.upgradeCta": "Upgrade to Sync Plus",
  "sharing.pausedTitle": "Vault sharing is paused",
  "sharing.restoreCta": "Restore sharing",
  "sharing.inviteHeading": "Invite collaborator",
  "sharing.invitePlaceholder": "teammate@example.com",
  "sharing.inviteEmailRequired": "Enter an email address to send an invitation.",
  "sharing.sendInvite": "Send invite",
  "sharing.inviteSent": ({ email }: { email: string }) => `Invitation sent to ${email}.`,
  "sharing.inviteLinkReady": "Invitation created. Share the link below with your collaborator.",
  "sharing.inviteResent": ({ email }: { email: string }) => `Invitation resent to ${email}.`,
  "sharing.inviteCanceled": ({ email }: { email: string }) => `Canceled invitation for ${email}.`,
  "sharing.copyLink": "Copy link",
  "sharing.linkCopied": "Invite link copied to clipboard.",
  "sharing.linkCopyFailed": "Select and copy the invite link manually.",
  "sharing.seatsUsed": ({ used, limit }: { used: number; limit: number }) =>
    `${used} of ${limit} seats used`,
  "sharing.seatsUnlimited": ({ used }: { used: number }) =>
    used === 1 ? "1 seat used" : `${used} seats used`,
  "sharing.membersHeading": "Members",
  "sharing.pendingInvitationsHeading": "Pending invitations",
  "sharing.pendingRequestsHeading": "Pending key requests",
  "sharing.roleOwner": "Owner",
  "sharing.roleAdmin": "Admin",
  "sharing.roleMember": "Member",
  "sharing.statusActive": "Active",
  "sharing.statusPendingKey": "Key approval needed",
  "sharing.statusRevoked": "Revoked",
  "sharing.resend": "Resend",
  "sharing.cancelInvite": "Cancel",
  "sharing.remove": "Remove",
  "sharing.removeConfirm": ({ member }: { member: string }) =>
    `Remove ${member} from this organization? Their access to shared vaults will be revoked.`,
  "sharing.memberRemoved": ({ member }: { member: string }) =>
    `Removed ${member} from the organization.`,

  "sync.downloading": "Downloading",
  "sync.uploading": "Uploading",
  "sync.completedCount": ({ count }: { count: number }) => `${count} completed`,
  "sync.completedTotal": ({ count, total }: { count: number; total: number }) =>
    `${count}/${total} completed`,
  account: "Account",
  audio: "Audio",
  authentication: "Authentication",
  "auth.openSignInAgain": "Open sign-in page again",
  "auth.signInOnThisDevice": "Sign in on this device",
  "auth.signInAgain": "Sign in again to sync.",
  "auth.signedIn": ({ name }: { name: string }) => `Signed in as ${name}.`,
  "auth.signedInDevice": "Signed in on this device.",
  "auth.signOut": "Sign out",
  "auth.signOutConfirmTitle": "Sign out?",
  "auth.signOutConfirm":
    "Your local notes stay on this device, but this vault will disconnect, local sync state will reset, and the stored vault key will be cleared.",
  "auth.showStatus": "Show auth status",
  "auth.notSignedIn": "Not signed in.",
  "auth.approvalReceived": "Approval received. Finishing sign-in...",
  "auth.deviceSignInCanceled": "Device sign-in canceled.",
  "auth.deviceSignInExpired": "Device sign-in expired. Start again from Obsidian.",
  "auth.deviceSignInFailed": ({ message }: { message: string }) =>
    `Device sign-in failed: ${message}`,
  "auth.deviceSignInStarting": "Device sign-in is starting...",
  "auth.openingBrowser": ({ code }: { code: string }) =>
    `Opening browser for device sign-in...\nCode: ${code}`,
  "auth.signedOutDevice": "Signed out on this device.",
  "auth.signedOutLocally": "Signed out on this device. The server could not be reached.",
  cancel: "Cancel",
  close: "Close",
  "configSync.appearance": "Appearance",
  "configSync.appearanceDesc": "Sync appearance settings from the vault configuration folder.",
  "configSync.communityPluginData": "Community plugin settings",
  "configSync.communityPluginDataDesc":
    "Sync community plugin data.json files. Restarting Obsidian may be required.",
  "configSync.communityPluginFiles": "Installed community plugins",
  "configSync.communityPluginFilesDesc": "Sync installed community plugin files.",
  "configSync.communityPluginList": "Active community plugin list",
  "configSync.communityPluginListDesc": "Sync the list of enabled community plugins.",
  "configSync.corePluginList": "Active core plugin list",
  "configSync.corePluginListDesc": "Sync the list of enabled core plugins.",
  "configSync.corePluginData": "Core plugin settings",
  "configSync.corePluginDataDesc":
    "Sync settings for core plugins such as graph, daily notes, and templates.",
  "configSync.desc":
    "Experimental: Sync selected files from the vault configuration folder on this device. Changes may take up to 1 minute to sync.",
  "configSync.header": "Vault configuration sync",
  "configSync.hotkeys": "Hotkeys",
  "configSync.hotkeysDesc": "Sync custom hotkey settings.",
  "configSync.mainSettings": "Main settings",
  "configSync.mainSettingsDesc": "Sync core app settings from the vault configuration folder.",
  "configSync.themesAndSnippets": "Themes and snippets",
  "configSync.themesAndSnippetsDesc": "Sync installed themes and CSS snippets.",
  "deleted.deletedAt": ({ deletedAt }: { deletedAt: string }) => `Deleted ${deletedAt}`,
  "deleted.empty": "No synced deleted files are available to restore.",
  "deleted.failed": ({ message }: { message: string }) => `Deleted file restore failed: ${message}`,
  "deleted.finished": ({ summary }: { summary: string }) =>
    `Deleted file restore finished: ${summary}.`,
  "deleted.header": "Deleted files",
  "deleted.hint": "Select synced deleted files to restore.",
  "deleted.loading": "Loading deleted files...",
  "deleted.previewFailed": ({ message }: { message: string }) =>
    `Deleted file preview failed: ${message}`,
  "deleted.purgeConfirm": ({ count }: { count: number }) =>
    `Permanently remove version history for ${count} selected deleted file${count === 1 ? "" : "s"}? These files will disappear from deleted files and cannot be previewed or restored.`,
  "deleted.purgeFailed": ({ message }: { message: string }) =>
    `Deleted file purge failed: ${message}`,
  "deleted.purgeSelected": "Permanently remove selected",
  "deleted.purgeSelectedCount": ({ count }: { count: number }) =>
    `Permanently remove selected (${count})`,
  "deleted.purgeFinished": ({ summary }: { summary: string }) =>
    `Deleted file purge finished: ${summary}.`,
  "deleted.purgedCount": ({ count }: { count: number }) => `${count} removed`,
  "deleted.restoreLimit": ({ count }: { count: number }) =>
    `Restore up to ${count} deleted files at a time.`,
  "deleted.restoreSelected": "Restore selected",
  "deleted.restoreSelectedCount": ({ count }: { count: number }) => `Restore selected (${count})`,
  "deleted.restoredCount": ({ count }: { count: number }) => `${count} restored`,
  "deleted.failedCount": ({ count }: { count: number }) => `${count} failed`,
  done: "Done",
  "diagnostics.groupHeading": "Diagnostics",
  "diagnostics.header": "Sync diagnostics",
  "diagnostics.desc": "Inspect recent sync events and copy logs for support.",
  "diagnostics.open": "View and copy logs",
  "diagnostics.title": "Sync diagnostics",
  "diagnostics.searchLabel": "Filter logs",
  "diagnostics.searchPlaceholder": "Filter logs...",
  "diagnostics.clearSearch": "Clear search",
  "diagnostics.filterAll": "All",
  "diagnostics.filterErrors": "Errors",
  "diagnostics.filterWarnings": "Warnings",
  "diagnostics.filterFiles": "Files",
  "diagnostics.pause": "Pause",
  "diagnostics.resume": "Resume",
  "diagnostics.matchCount": ({ shown, total }: { shown: number; total: number }) =>
    `${shown} matching of ${total}`,
  "diagnostics.totalCount": ({ count }: { count: number }) =>
    `${count} ${count === 1 ? "event" : "events"}`,
  "diagnostics.pausedBanner": "Live updates paused",
  "diagnostics.pausedBuffered": ({ count }: { count: number }) =>
    `Live updates paused — ${count} new ${count === 1 ? "event" : "events"} buffered`,
  "diagnostics.jumpToLatest": "Jump to latest",
  "diagnostics.noMatches": "No sync logs match your filter.",
  "diagnostics.export": "Export",
  "diagnostics.exported": "Sync logs exported.",
  "diagnostics.exportFailed": "Could not export sync logs.",
  "diagnostics.copy": "Copy logs",
  "diagnostics.copied": "Sync logs copied to the clipboard.",
  "diagnostics.copyFailed": "Could not copy sync logs. Select the text and copy it manually.",
  "diagnostics.clear": "Clear logs",
  "diagnostics.clearFailed": "Could not clear saved sync logs.",
  "diagnostics.cleared": "Sync logs cleared.",
  "diagnostics.empty": "No sync diagnostics have been recorded.",
  "excluded.availableEmpty": "No folders are currently available to exclude.",
  "excluded.count": ({ count }: { count: number }) =>
    `${count} folder${count === 1 ? "" : "s"} excluded on this device.`,
  "excluded.folderDesc": "Excluded from sync on this device.",
  "excluded.header": "Excluded folders",
  "excluded.inherited": ({ parent }: { parent: string }) => `Inherited from "${parent}".`,
  "excluded.none": "No excluded folders on this device.",
  "excluded.noMatches": "No folders match your filter.",
  "excluded.remove": "Remove",
  "excluded.searchPlaceholder": "Filter folders...",
  "excluded.selectHint": "Select folders that should never sync from this device.",
  "fileMenu.exclude": "Exclude from Synch",
  "fileMenu.excludedNotice": ({ path }: { path: string }) =>
    `Excluded "${path}" from Synch on this device.`,
  "fileMenu.include": "Include in Synch",
  "fileMenu.includedNotice": ({ path }: { path: string }) =>
    `Included "${path}" in Synch on this device.`,
  "fileSync.audioDesc": "Sync audio attachments on this device.",
  "fileSync.header": "File sync",
  "fileSync.hint":
    "Choose which files this device uploads and downloads. Excluding a file keeps existing copies on this device and on the server.",
  "fileSync.imagesDesc": "Sync image attachments on this device.",
  "fileSync.other": "Other file types",
  "fileSync.otherDesc": "Sync additional non-markdown file types on this device.",
  "fileSync.pdfDesc": "Sync PDF attachments on this device.",
  "fileSync.videosDesc": "Sync video attachments on this device.",
  "ignorePatterns.count": ({ count }: { count: number }) =>
    `${count} pattern${count === 1 ? "" : "s"} active on this device.`,
  "ignorePatterns.header": "Ignore patterns",
  "ignorePatterns.hint":
    "Enter one glob pattern per line (*, **, ?). A leading slash matches from the vault root. Matching files are skipped on this device without deleting existing copies.",
  "ignorePatterns.invalidLine": ({ line, message }: { line: number; message: string }) =>
    `Line ${line}: ${message}`,
  "ignorePatterns.matchedCount": ({ count }: { count: number }) =>
    `${count} matching vault file${count === 1 ? "" : "s"} skipped`,
  "ignorePatterns.matchedMore": ({ count }: { count: number }) =>
    `+${count} more matching file${count === 1 ? "" : "s"}`,
  "ignorePatterns.modalTitle": "Ignore patterns (this device)",
  "ignorePatterns.none": "No ignore patterns on this device.",
  "ignorePatterns.noMatches": "No vault files currently match these patterns.",
  "ignorePatterns.placeholder": "*.tmp\nexports/**\n*.bak",
  "hiddenFolders.availableEmpty": "No selectable hidden folders were found.",
  "hiddenFolders.count": ({ count }: { count: number }) =>
    `${count} hidden folder${count === 1 ? "" : "s"} included on this device.`,
  "hiddenFolders.folderDesc": "Included in sync on this device.",
  "hiddenFolders.header": "Hidden folders",
  "hiddenFolders.inherited": ({ parent }: { parent: string }) => `Inherited from "${parent}".`,
  "hiddenFolders.none": "No hidden folders included on this device.",
  "hiddenFolders.remove": "Remove",
  "hiddenFolders.selectHint": "Select hidden folders to sync from this device.",
  images: "Images",
  loadMore: "Load more",
  loading: "Loading...",
  manage: "Manage",
  "network.checking": "Checking...",
  "network.required": "Network connection required",
  "network.requiredDesc": "Connect to the internet to check sign-in.",
  "network.unreachableDesc": ({ url }: { url: string }) =>
    `Could not reach ${url}. Check your connection and try again.`,
  "plugin.serverUpdate": "Server update",
  "plugin.serverGuide": "Update guide",
  "plugin.retryServer": "Retry connection",
  "plugin.serverUpdateRecommended": ({ deadline }: { deadline: string }) =>
    `Sync still works. Update the Synch server to the latest version by ${deadline}.`,
  "plugin.serverUpdateRequired": "Update the Synch server to the latest version to resume sync.",
  "plugin.latestAvailable": "Update Synch from Community plugins",
  "plugin.openCommunityPlugins": "Open Community plugins",
  "plugin.updateAvailable": "Update available",
  "plugin.updateAvailableDesc": ({ version }: { version: string }) =>
    `Synch ${version} is available. Update it from Community plugins.`,
  "plugin.updateRequired": "Update required",
  "plugin.updateRequiredStatus": "Update required.",
  preview: "Preview",
  "preview.loading": "Loading preview...",
  refresh: "Refresh",
  refreshing: "Refreshing...",
  save: "Save",
  "server.current": "Current server",
  "server.currentOfflineCloudDesc": "Synch Cloud. Sign out locally to switch servers.",
  "server.currentOfflineSelfHostedDesc": ({ url }: { url: string }) =>
    `${url} (self-hosted). Sign out locally to change the server URL.`,
  "server.currentSignedInDesc": ({ url }: { url: string }) =>
    `${url} (self-hosted). Sign out to change servers.`,
  "server.descDefault": "Turn this on only if you host your own Synch server.",
  "server.descDisconnectVault": "Disconnect the current vault before changing servers.",
  "server.descFinishSignIn": "Finish or cancel sign-in before changing servers.",
  "server.heading": "Server",
  "server.mode": "Use a self-hosted server",
  "server.placeholder": "https://sync.example.com",
  "server.saved": "Server URL saved.",
  "server.savedCloud": "Default server selected.",
  "server.saveFailed": ({ message }: { message: string }) =>
    `Server settings could not be saved: ${message}`,
  "server.signOutToChange": "Sign out to switch servers.",
  "server.verified": "Verified",
  "server.version": "Server version",
  "server.versionUnknown": "Unknown",
  "server.url": "Self-hosted server URL",
  "server.urlDesc": "Enter the URL for the Synch server you host.",
  "setupUri.export": "Export device setup",
  "setupUri.exportDesc":
    "Encrypt your server URL and vault key with a temporary transfer passphrase to onboard another device.",
  "setupUri.exportUnavailable": "Connect a remote vault before exporting device setup.",
  "setupUri.import": "Import Setup URI",
  "setupUri.importDesc":
    "Paste an encrypted Setup URI or open an obsidian://synch-setup link to configure this device.",
  "setupUri.importTitle": "Import device setup",
  "setupUri.importIntro":
    "Review the server and vault below, then enter the transfer passphrase from your other device.",
  "setupUri.importInputLabel": "Setup URI",
  "setupUri.importInputPlaceholder": "obsidian://synch-setup?v=1&payload=...",
  "setupUri.importContinue": "Continue",
  "setupUri.importSubmit": "Import and sign in",
  "setupUri.importOverwriteConfirm": ({ host }: { host: string }) =>
    `Replace the saved server URL with ${host}`,
  "setupUri.importCurrentServer": ({ url }: { url: string }) => `Current saved server: ${url}`,
  "setupUri.importSignOutFirst": "Sign out on this device before importing a Setup URI.",
  "setupUri.importCancelLoginFirst":
    "Finish or cancel the active sign-in before importing a Setup URI.",
  "setupUri.importDisconnectFirst": "Disconnect the current vault before importing a Setup URI.",
  "setupUri.checkingServer": "Checking server...",
  "setupUri.serverVerified": ({ version }: { version: string | null }) =>
    version ? `Verified (${version})` : "Verified",
  "setupUri.retryHealth": "Retry health check",
  "setupUri.passphraseLabel": "Transfer passphrase",
  "setupUri.passphrasePlaceholder": "Enter or generate a passphrase",
  "setupUri.importPassphrasePlaceholder": "Enter transfer passphrase",
  "setupUri.generate": "Generate",
  "setupUri.qrAlt": "Encrypted setup QR code",
  "setupUri.qrPlaceholder":
    "Enter a transfer passphrase and select Generate to create your QR code.",
  "setupUri.copyUri": "Copy Setup URI",
  "setupUri.copied": "Copied",
  "setupUri.copiedNotice": "Setup URI copied to clipboard.",
  "setupUri.copyFailed": "Could not copy Setup URI. Select and copy it manually.",
  "setupUri.securityNote":
    "Session tokens are never included. You will approve sign-in on the new device.",
  "setupUri.connectingVault": ({ name }: { name: string }) => `Connecting vault "${name}"...`,
  "setupUri.connectFailed": ({ message }: { message: string }) =>
    `Could not connect imported vault: ${message}`,
  "status.openConflicts": "Open conflicts",
  "status.openSettings": "Open Synch settings",
  "status.storageAlmostFull": "Synch storage is almost full.",
  "status.storageApproachingLimit": "Synch storage is approaching its limit.",
  "storage.approaching": ({ usage }: { usage: string }) => `Approaching storage limit: ${usage}`,
  "storage.askAdminToUpgrade": "Ask an organization admin to upgrade storage.",
  "storage.checking": "Checking storage usage...",
  "storage.deletedFiles": "Deleted files",
  "storage.label": "Storage",
  "storage.needsMore": "More storage is needed to sync.",
  "storage.needsMoreWithUsage": ({ usage }: { usage: string }) =>
    `${usage} — More storage is needed to sync.`,
  "storage.openSettings": "Open Synch settings",
  "storage.resumeSync": "Resume sync",
  "storage.warning": ({ usage }: { usage: string }) => `Storage almost full: ${usage}`,
  "storage.quotaExceeded": "Storage quota exceeded. Sync has been paused.",
  "subscription.canceling": ({ plan, periodEnd }: { plan: string; periodEnd: string }) =>
    `${plan}. Current period ends ${periodEnd}.`,
  "subscription.checking": "Checking subscription...",
  "subscription.currentPlan": ({ plan }: { plan: string }) => plan,
  "subscription.failed": "Subscription status could not be loaded.",
  "subscription.freePlan": "Sync Free",
  "subscription.label": "Subscription",
  "subscription.manage": "Manage subscription",
  "subscription.planWithLimit": ({ plan, limit }: { plan: string; limit: string }) =>
    `${plan} (${limit})`,
  "subscription.plusPlan": "Sync Plus",
  "subscription.starterPlan": "Sync Starter",
  "subscription.upgrade": "Upgrade",
  "subscription.upgradeToPlus": "Upgrade to Plus",
  "sync.connectRemoteVault": "Connect a remote vault to start syncing.",
  "sync.cursorMismatch":
    "Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.",
  "sync.conflictPolicy": "Conflict handling",
  "sync.conflictPolicyDesc":
    "Try automatic merging first. If it cannot resolve a conflict, keep a conflict copy or prefer the remote version. Prefer remote discards conflicting local changes without a copy.",
  "sync.conflictPolicyCopy": "Keep a conflict copy (default)",
  "sync.conflictPolicyRemote": "Prefer remote",
  "sync.conflictLocalSaved": ({ path }: { path: string }) =>
    `Sync conflict detected. Your local changes were saved to "${path}".`,
  "sync.conflictRemoteKept": ({ path }: { path: string }) =>
    `Sync conflict detected for "${path}". The remote version will be kept.`,
  "sync.incompatiblePathBlocked":
    "Synch cannot sync this file because its path is incompatible. Rename the file or folder to continue.",
  "sync.incompatiblePathBlockedCount": ({ count }: { count: number }) =>
    `${count} ${count === 1 ? "file has" : "files have"} an incompatible path.`,
  "sync.runtimeUnavailable": "Synch couldn’t start syncing. Restart Obsidian to try again.",
  "sync.label": "Sync",
  "sync.now": "Sync now",
  "sync.frequency": "Sync frequency",
  "sync.frequencyDesc":
    "Choose how often local and remote changes are synchronized. Periodic sync reduces storage operations but delays changes on other devices.",
  "sync.frequencyRealtime": "Real-time",
  "sync.frequency30Seconds": "Every 30 seconds",
  "sync.frequency1Minute": "Every minute",
  "sync.frequency3Minutes": "Every 3 minutes",
  "sync.frequency5Minutes": "Every 5 minutes",
  "sync.frequency10Minutes": "Every 10 minutes",
  "sync.frequency15Minutes": "Every 15 minutes",
  "sync.frequency20Minutes": "Every 20 minutes",
  "sync.frequency30Minutes": "Every 30 minutes",
  "sync.pathCollision": ({ path }: { path: string }) =>
    `Sync path collision detected. The remote file was saved to "${path}".`,
  "sync.rollbackDetected": ({ path }: { path: string }) =>
    `Sync server sent an outdated version of "${path}". It was ignored to avoid overwriting newer changes.`,
  "sync.unavailable": "Sync is unavailable. Try connecting again later.",
  "sync.localEditsPreserved": "Your local edits are preserved.",
  "sync.paused": "Sync paused",
  "sync.initialSyncBanner":
    "Vault connected — sync is paused. Review your file sync rules below before starting your first sync. Local files will merge with remote files.",
  "sync.pausedBeforeInitialSync": "Paused before initial sync",
  "sync.pausedBeforeInitialSyncNamed": ({ name }: { name: string }) =>
    `Connected to ${name} · Paused before initial sync`,
  "sync.start": "Start sync",
  "sync.state.attention_needed": "attention needed",
  "sync.state.not_ready": "not ready",
  "sync.state.offline": "offline",
  "sync.state.paused": "paused",
  "sync.state.server_paused": "Paused for server repair. Your local edits are preserved.",
  "sync.state.pending": "waiting to sync",
  "sync.state.reconciling": "checking for changes",
  "sync.state.reconnecting": "reconnecting",
  "sync.state.syncing": "syncing",
  "sync.state.up_to_date": "up to date",
  "sync.status": ({ label, percent }: { label: string; percent: number }) => `${label} ${percent}%`,
  "sync.disconnect": "Disconnect",
  "sync.pauseSaveFailed":
    "Sync is paused, but Obsidian couldn’t save the change. Sync may resume after a restart.",
  "sync.retryPauseSave": "Retry saving pause",
  "sync.stop": "Stop sync",
  "vault.backupAcknowledge": "I backed up this vault",
  "vault.backupConfirm": "I backed up, create vault",
  "vault.backupHeader": "Back Up Your Vault",
  "vault.backupHint": "Back up your vault before continuing.",
  "vault.backupRisk":
    "Creating a remote vault can affect this local Obsidian vault's file structure or sync state.",
  "vault.changePassword": "Change vault password",
  "vault.changePasswordDesc":
    "Update the password that encrypts this vault on your devices without re-uploading files.",
  "vault.changePasswordHeader": "Change vault password",
  "vault.changePasswordHint":
    "Update the password that encrypts this vault on your devices. Your synced files stay untouched.",
  "vault.limitReachedHeader": "Vault limit reached",
  "vault.limitReachedDesc": ({ plan, limit }: { plan: string; limit: number }) =>
    `Your ${plan} plan allows up to ${limit} synced ${limit === 1 ? "vault" : "vaults"}. Upgrade your plan or delete an existing remote vault to create a new one.`,
  "vault.limitReachedMultiOrgDesc":
    "All organizations you can create vaults in have reached their synced vault limit. Upgrade a plan or delete an existing remote vault to create a new one.",
  "vault.confirmNewPassword": "Confirm new password",
  "vault.confirmPassword": "Confirm password",
  "vault.confirmPasswordDesc": "Repeat the same password.",
  "vault.connect": "Connect vault",
  "vault.create": "Create vault",
  "vault.createHeader": "Create vault",
  "vault.createHint":
    "Your vault is encrypted on this device with your password before anything is uploaded. Only your devices can decrypt it.",
  "vault.currentPassword": "Current password",
  "vault.currentPasswordIncorrect": "Current password is incorrect.",
  "vault.currentPasswordPlaceholder": "Enter current password",
  "vault.currentPasswordRequired": "Current password is required.",
  "vault.disconnect": "Disconnect vault",
  "vault.disconnectConfirmTitle": "Disconnect vault?",
  "vault.disconnectConfirm":
    "Your local notes stay on this device, but syncing will stop and local sync state will reset. Reconnecting later will re-index your vault.",
  "vault.remote": "Remote vault",
  "vault.manage": "Vault management",
  "vault.manageDesc": "Manage remote vaults for your account.",
  "vault.manageRemote": "Manage remote vaults",
  "vault.name": "Vault name",
  "vault.nameDesc": "A display name for this vault.",
  "vault.namePlaceholder": "Personal",
  "vault.nameRequired": "Vault name is required.",
  "vault.newPassword": "New vault password",
  "vault.newPasswordPlaceholder": "Enter new vault password",
  "vault.noConnectedVaultForPasswordChange": "Connect a remote vault before changing its password.",
  "vault.noVaults": "No vault exists yet for this account.",
  "vault.hidePassword": "Hide password",
  "vault.password": "Password",
  "vault.passwordChanged": "Vault password updated.",
  "vault.passwordConfirmPlaceholder": "Repeat vault password",
  "vault.passwordDescCreate":
    "Encrypts your vault on this device. Your password never leaves your device.",
  "vault.passwordMismatch": "Passwords do not match.",
  "vault.passwordRequired": "Password is required.",
  "vault.passwordNoOuterSpaces": "Password cannot start or end with spaces.",
  "vault.passwordMinLength": ({ count }: { count: number }) =>
    `Password must be at least ${count} characters.`,
  "vault.passwordMaxLength": ({ count }: { count: number }) =>
    `Password must be ${count} characters or fewer.`,
  "vault.passwordTooWeak": "Password is too easy to guess. Use a longer passphrase.",
  "vault.passwordRepeated": "Password cannot be one repeated character.",
  "vault.passwordSequence": "Password cannot be a simple sequence.",
  "vault.passwordRulesLabel": "Password requirements",
  "vault.passwordRuleRequired": "Password entered",
  "vault.passwordRuleOuterSpaces": "No leading or trailing spaces",
  "vault.passwordRuleMinLength": ({ count }: { count: number }) => `At least ${count} characters`,
  "vault.passwordRuleMaxLength": ({ count }: { count: number }) => `At most ${count} characters`,
  "vault.passwordRuleTooWeak": "Not a common phrase",
  "vault.passwordRuleRepeated": "Not one repeated character",
  "vault.passwordRuleSequence": "Not a simple sequence",
  "vault.passwordPlaceholder": "Enter vault password",
  "vault.recoveryUnavailablePlan":
    "Forgot your password? Passwords cannot be reset on this plan because only your devices can decrypt this vault.",
  "vault.recoveryUnavailableSolo":
    "Forgot your password? No other active vault administrator has access to this vault, so a forgotten password cannot be reset.",
  "vault.setting": "Vault",
  "vault.showPassword": "Show password",
  "vault.soloPasswordWarning":
    "Solo vault: If you forget this password, it cannot be reset because only your devices can decrypt your vault.",
  "vault.updatePassword": "Update password",
  "vault.viewDeletedFiles": "View deleted files",
  "vault.deletedFilesDesc": "Review synced files that were deleted from this vault.",
  "vault.disconnected": ({ label }: { label: string }) =>
    `Vault ${label} disconnected from this device.`,
  "vault.connected": ({ label }: { label: string }) => `Vault ${label} connected on this device.`,
  "vault.createdConnected": ({ label }: { label: string }) =>
    `Vault ${label} created and connected.`,
  "vault.loaded": ({ label }: { label: string }) => `Vault ${label} loaded on this device.`,
  "vault.notActive": "A vault is stored on this device but not active.",
  "vault.notConfigured": "No vault is configured on this device.",
  "vault.remoteAccessUnavailable":
    "Remote vault access is no longer available. Synch disconnected this Obsidian vault.",
  "vault.remoteRemoved": "Remote vault was removed. Synch disconnected this Obsidian vault.",
  "vault.showStatus": "Show vault status",
  "version.beforeDelete": "Before delete",
  "version.beforeRestore": "Before restore",
  "version.deletedState": "Deleted",
  "version.deleteFile": "Delete file",
  "version.deleteConfirm": ({ capturedAt }: { capturedAt: string }) =>
    `The file was already deleted in the version from ${capturedAt}. Delete the current file and sync the deletion to your other devices?`,
  "version.fileDeleted": "Deletion synced.",
  "version.dirty": "Sync local changes before restoring.",
  "version.displayText": "Synch version history",
  "version.empty": "No version history for this file.",
  "version.header": "Version history",
  "version.diffAdded": "Current file",
  "version.diffNoChanges": "No differences from the current file.",
  "version.diffRemoved": "Selected version",
  "version.loadingHistory": "Loading history...",
  "version.manual": "Manual",
  "version.openSyncedFile": "Open a synced file to view its history.",
  "version.previewCopy": "Copy",
  "version.previewCopied": "Version text copied to the clipboard.",
  "version.previewCopyFailed": "Could not copy version text.",
  "version.previewDiff": "Diff",
  "version.previewFullText": "Full text",
  "version.previewHeader": "Version preview",
  "version.previewFailed": ({ message }: { message: string }) =>
    `Version preview failed: ${message}`,
  "version.restore": "Restore",
  "version.restoreConfirm": ({ capturedAt }: { capturedAt: string }) =>
    `Restore version from ${capturedAt}?`,
  "version.restoreFailed": ({ message }: { message: string }) =>
    `Version restore failed: ${message}`,
  "version.restored": "Version restored.",
  "version.syncFirst": "Sync first",
  "version.viewHistory": "View version history",
  "conflict.viewName": "Conflicts",
  "conflict.header": "Sync conflicts",
  "status.conflicts": ({ count }: { count: number }) =>
    `${count} ${count === 1 ? "conflict" : "conflicts"}`,
  "vault.openVersionHistory": "Open version history",
  "vault.versionHistoryDesc": "Inspect and restore previous versions of the active note.",
  "conflict.settingsCount": ({ count }: { count: number }) =>
    `${count} unresolved conflict ${count === 1 ? "copy" : "copies"}`,
  "conflict.settingsEmpty": "No unresolved conflict copies.",
  "conflict.openPane": "Open conflict view",
  "conflict.empty":
    "No conflict copies found. Synch saves conflict copies next to the original files.",
  "conflict.loading": "Looking for conflict copies...",
  "conflict.count": ({ count }: { count: number }) =>
    `${count} conflict ${count === 1 ? "copy" : "copies"}`,
  "conflict.copyPath": ({ path }: { path: string }) => `Copy: ${path}`,
  "conflict.originalPath": ({ path }: { path: string }) => `Original: ${path}`,
  "conflict.originalMissing": "The original file no longer exists. Resolving will recreate it.",
  "conflict.sizeDifference": ({
    copySize,
    originalSize,
  }: {
    copySize: string;
    originalSize: string;
  }) => `Copy ${copySize} · original ${originalSize}`,
  "conflict.keepOriginal": "Keep original",
  "conflict.keepCopy": "Keep copy",
  "conflict.merge": "Merge automatically",
  "conflict.mergeUnavailable":
    "The two versions rewrite the same lines, so they cannot be combined automatically. Choose one to keep.",
  "conflict.mergeAvailable": "This copy only adds to the original, so it can be combined safely.",
  "conflict.keepBoth": "Keep both",
  "conflict.applyMerged": "Apply merged result",
  "conflict.previewMerged": "Preview merged",
  "conflict.hunkLabel": ({
    index,
    startLine,
    endLine,
  }: {
    index: number;
    startLine: number;
    endLine: number;
  }) =>
    startLine === endLine
      ? `Hunk ${index} · Line ${startLine}`
      : `Hunk ${index} · Lines ${startLine}–${endLine}`,
  "conflict.hunksChosen": ({ chosen, total }: { chosen: number; total: number }) =>
    `${chosen} of ${total} ${total === 1 ? "hunk" : "hunks"} chosen`,
  "conflict.selectAll": "Select all",
  "conflict.selectFile": ({ name }: { name: string }) => `Select ${name}`,
  "conflict.selectedCount": ({ count }: { count: number }) => `${count} selected`,
  "conflict.keepOriginalCount": ({ count }: { count: number }) => `Keep original (${count})`,
  "conflict.keepCopyCount": ({ count }: { count: number }) => `Keep copy (${count})`,
  "conflict.bulkConfirmKeepOriginal": ({ count }: { count: number }) =>
    `Keep the original for ${count} selected ${count === 1 ? "conflict" : "conflicts"} and discard ${count === 1 ? "its conflict copy" : "their conflict copies"}?`,
  "conflict.bulkConfirmKeepCopy": ({ count }: { count: number }) =>
    `Replace ${count} selected ${count === 1 ? "original" : "originals"} with ${count === 1 ? "its conflict copy" : "their conflict copies"}?`,
  "conflict.bulkResolved": ({ count }: { count: number }) =>
    `Resolved ${count} ${count === 1 ? "conflict" : "conflicts"}.`,
  "conflict.bulkSummary": ({
    resolved,
    skipped,
    details,
  }: {
    resolved: number;
    skipped: number;
    details: string;
  }) =>
    `Resolved ${resolved} ${resolved === 1 ? "conflict" : "conflicts"}. ${skipped} skipped: ${details}`,
  "conflict.badge": ({ count }: { count: number }) =>
    `${count} ${count === 1 ? "conflict" : "conflicts"}`,
  "conflict.resolve": "Resolve",
  "conflict.resolveKeepOriginal": ({ path }: { path: string }) =>
    `Keep the original “${path}” and discard this conflict copy?`,
  "conflict.resolveKeepCopy": ({ path }: { path: string }) =>
    `Replace “${path}” with this conflict copy?`,
  "conflict.resolveMerge": ({ path }: { path: string }) =>
    `Merge both versions into “${path}” and remove the conflict copy?`,
  "conflict.resolveFailed": ({ message }: { message: string }) =>
    `Conflict could not be resolved: ${message}`,
  "conflict.resolvedKeepOriginal": "Conflict copy discarded.",
  "conflict.resolvedKeepCopy": "Conflict copy kept.",
  "conflict.resolvedMerge": "Versions merged.",
  "conflict.previewHeader": "Conflict preview",
  "conflict.diffLegendCopy": "Conflict copy",
  "conflict.diffLegendOriginal": "Original",
  "conflict.binaryNotice":
    "This file is not text, so the two versions cannot be compared or merged. Choose one to keep.",
  "conflict.diffNoChanges": "The two versions are identical.",
  "conflict.dismiss": "Hide",
  "conflict.dismissHint": "Removes this copy from the list without changing any file.",
  "error.detail": ({ context, message }: { context: string; message: string }) =>
    `${context}: ${message}`,
  "error.unknownCode": ({ context, code }: { context: string; code: string }) =>
    `${context}. (Error code: ${code})`,
  "error.code.sync_paused":
    "Vault sync is temporarily paused for server repair. Your local edits are preserved. Try retrying the connection in Synch settings later.",
  "error.code.sharing_suspended":
    "Shared vault sync is paused until the organization renews Sync Plus.",
  "error.code.quota_exceeded":
    "Storage quota exceeded. Free space by removing deleted files or upgrade your plan in Synch settings.",
  "error.code.vault_limit_exceeded":
    "Your current plan has reached its remote vault limit. Delete an unused vault or upgrade your plan to create another.",
  "error.code.vault_access_denied":
    "Access to this remote vault is no longer available. Check your permissions or reconnect in Synch settings.",
  "error.autoSync": "Automatic sync failed",
  "error.autoSyncInitialization": "Automatic sync initialization failed",
  "error.autoSyncResume": "Automatic sync could not resume",
  "error.hiddenFolderScan": "Hidden folder scan failed",
  "error.localSyncStateReset": "Local sync state reset failed",
  "error.localSyncStoreInitialization": "Local sync store initialization failed",
  "error.pluginSettingsInitialization": "Plugin settings initialization failed",
  "error.syncEventHandling": "Sync event handling failed",
  "error.syncFileRuleUpdate": "Sync file rule update failed",
  "error.vaultConnection": "Vault connection failed",
  "error.vaultCreation": "Vault creation failed",
  "error.vaultDisconnect": "Vault disconnect failed",
  "error.vaultPasswordChange": "Vault password update failed",
  "error.vaultRestore": "Vault restore failed",
  videos: "Videos",
} as const;
