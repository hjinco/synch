import { en } from "./en";

export const de = {
  ...en,
  "vault.choose": "Vault auswählen",
  "vault.yourVaults": "Deine Vaults",
  "vault.sharedWithYou": "Mit dir geteilt",
  "vault.allVaults": "Alle Vaults",
  "vault.accessApproved":
    "Zugriff genehmigt. Lege dein eigenes Passwort fest, um dich zu verbinden.",
  "vault.copyCode": "Code kopieren",
  "vault.codeCopied": "Bestätigungscode in die Zwischenablage kopiert.",
  "vault.codeCopyFailed":
    "Bestätigungscode konnte nicht kopiert werden. Markiere den Code und kopiere ihn manuell.",
  "vault.checkApproval": "Genehmigung prüfen",
  "vault.requestHelp": "Neue Anfrage nötig?",
  "vault.invitedNeedsEmpty":
    "Eingeladene Vaults können nur mit einem leeren lokalen Vault verbunden werden. Erstelle einen neuen Obsidian-Vault, aktiviere dort Synch und verbinde ihn erneut.",
  "vault.nonEmptyPersonalWarning":
    "Dieser lokale Vault enthält bereits Dateien. Beim Start der Synchronisierung werden lokale und entfernte Dateien zusammengeführt. Erstelle vor dem Verbinden ein Backup deines lokalen Vaults.",
  "vault.nonEmptyPersonalConfirm":
    "Ich habe meinen Vault gesichert und verstehe, dass lokale und entfernte Dateien zusammengeführt werden",
  "sync.initialSyncBanner":
    "Vault verbunden — Synchronisierung ist pausiert. Überprüfe unten deine Dateisynchronisierungsregeln, bevor du die erste Synchronisierung startest. Lokale Dateien werden mit entfernten Dateien zusammengeführt.",
  "sync.pausedBeforeInitialSync": "Vor der ersten Synchronisierung pausiert",
  "sync.pausedBeforeInitialSyncNamed": ({ name }: { name: string }) =>
    `Verbunden mit ${name} · Vor der ersten Synchronisierung pausiert`,
  "vault.saveAndConnect": "Passwort speichern und verbinden",

  "sharing.organization": "Organisation",
  "sharing.title": "Vault-Freigabe",
  "sharing.connectToSetUp":
    "Beantrage unter Vault verbinden die Schlüsselfreigabe und richte dein Passwort ein.",
  "sharing.loading": "Vaults werden geladen…",
  "sharing.noVaults":
    "Keine Vaults verfügbar. Nimm eine Organisationseinladung im Browser an und aktualisiere die Ansicht.",
  "sharing.accessNeeded": "Schlüsselfreigabe erforderlich",
  "sharing.connected": "Auf diesem Gerät verbunden",
  "sharing.notConnected": "Auf diesem Gerät nicht verbunden",
  "sharing.unavailable": "Freigabe ist für diesen Vault nicht verfügbar.",
  "sharing.noRequests": "Keine ausstehenden Schlüsselanfragen",
  "sharing.organizations": "Organisationen verwalten",
  "sharing.refresh": "Aktualisieren",
  "sharing.suspended":
    "Gemeinsame Synchronisierung erfordert ein aktives Plus-Abo. Bei Self-Hosting ist sie enthalten.",
  "sharing.setup": "Zugriff einrichten",
  "sharing.requestHelp":
    "Bitte einen Vault-Administrator um Freigabe. Schließe die Einrichtung auf diesem Gerät ab.",
  "sharing.request": "Freigabe anfordern",
  "sharing.yourCode":
    "Übermittle diesen vollständigen Prüfcode über einen separaten vertrauenswürdigen Kanal an deinen Administrator.",
  "sharing.waiting": "Warte auf die Freigabe durch einen Administrator.",
  "sharing.restartHelp":
    "Wurde diese Anfrage auf einem anderen Gerät erstellt, kehre dorthin zurück oder ersetze sie hier.",
  "sharing.restart": "Anfrage ersetzen",
  "sharing.approveHelp":
    "Gib den vollständigen Prüfcode ein, den du über einen separaten vertrauenswürdigen Kanal von dieser Person erhalten hast. Gespeicherte Versionen werden ebenfalls geteilt.",
  "sharing.connectFirst":
    "Verbinde diesen Vault mit deinem eigenen Passwort, bevor du den Zugriff genehmigst.",
  "sharing.code": "Prüfcode des Empfängers",
  "sharing.approve": "Genehmigen",
  "sharing.approved": ({ member, vault }: { member: string; vault: string }) =>
    `Zugriff von ${member} auf „${vault}“ genehmigt.`,
  "sharing.setPassword": "Mein Vault-Passwort festlegen",
  "sharing.save": "Speichern",
  "sharing.accountChanged": "Konto oder Server wurde geändert. Öffne dieses Fenster erneut.",

  "sync.downloading": "Wird heruntergeladen",
  "sync.uploading": "Wird hochgeladen",
  "sync.completedCount": ({ count }: { count: number }) => `${count} abgeschlossen`,
  "sync.completedTotal": ({ count, total }: { count: number; total: number }) =>
    `${count}/${total} abgeschlossen`,
  account: "Konto",
  audio: "Audio",
  authentication: "Authentifizierung",
  "auth.openSignInAgain": "Anmeldeseite erneut öffnen",
  "auth.signInOnThisDevice": "Auf diesem Gerät anmelden",
  "auth.signInAgain": "Melden Sie sich erneut an, um zu synchronisieren.",
  "auth.signedIn": ({ name }: { name: string }) => `Angemeldet als ${name}.`,
  "auth.signedInDevice": "Auf diesem Gerät angemeldet.",
  "auth.signOut": "Abmelden",
  "auth.showStatus": "Authentifizierungsstatus anzeigen",
  "auth.notSignedIn": "Nicht angemeldet.",
  "auth.approvalReceived": "Freigabe erhalten. Anmeldung wird abgeschlossen...",
  "auth.deviceSignInCanceled": "Geräteanmeldung abgebrochen.",
  "auth.deviceSignInExpired": "Geräteanmeldung abgelaufen. Starten Sie erneut in Obsidian.",
  "auth.deviceSignInFailed": ({ message }: { message: string }) =>
    `Geräteanmeldung fehlgeschlagen: ${message}`,
  "auth.deviceSignInStarting": "Geräteanmeldung wird gestartet...",
  "auth.openingBrowser": ({ code }: { code: string }) =>
    `Browser für die Geräteanmeldung wird geöffnet...\nCode: ${code}`,
  "auth.signedOutDevice": "Auf diesem Gerät abgemeldet.",
  cancel: "Abbrechen",
  close: "Schließen",
  "configSync.appearance": "Erscheinungsbild",
  "configSync.appearanceDesc":
    "Erscheinungsbild-Einstellungen aus dem Vault-Konfigurationsordner synchronisieren.",
  "configSync.communityPluginData": "Community-Plugin-Einstellungen",
  "configSync.communityPluginDataDesc":
    "data.json-Dateien von Community-Plugins synchronisieren. Ein Neustart von Obsidian kann erforderlich sein.",
  "configSync.communityPluginFiles": "Installierte Community-Plugins",
  "configSync.communityPluginFilesDesc": "Dateien installierter Community-Plugins synchronisieren.",
  "configSync.communityPluginList": "Liste aktiver Community-Plugins",
  "configSync.communityPluginListDesc": "Die Liste aktivierter Community-Plugins synchronisieren.",
  "configSync.corePluginList": "Liste aktiver Kern-Plugins",
  "configSync.corePluginListDesc": "Die Liste aktivierter Kern-Plugins synchronisieren.",
  "configSync.corePluginData": "Kern-Plugin-Einstellungen",
  "configSync.corePluginDataDesc":
    "Einstellungen für Kern-Plugins wie Graph, Daily Notes und Templates synchronisieren.",
  "configSync.desc":
    "Experimentell: Ausgewählte Dateien aus dem Vault-Konfigurationsordner auf diesem Gerät synchronisieren. Änderungen können bis zu 1 Minute brauchen.",
  "configSync.header": "Synchronisierung der Vault-Konfiguration",
  "configSync.hotkeys": "Tastenkürzel",
  "configSync.hotkeysDesc": "Benutzerdefinierte Tastenkürzel synchronisieren.",
  "configSync.mainSettings": "Haupteinstellungen",
  "configSync.mainSettingsDesc":
    "Kern-App-Einstellungen aus dem Vault-Konfigurationsordner synchronisieren.",
  "configSync.themesAndSnippets": "Themes und Snippets",
  "configSync.themesAndSnippetsDesc": "Installierte Themes und CSS-Snippets synchronisieren.",
  "deleted.deletedAt": ({ deletedAt }: { deletedAt: string }) => `Gelöscht ${deletedAt}`,
  "deleted.empty":
    "Es sind keine synchronisierten gelöschten Dateien zum Wiederherstellen verfügbar.",
  "deleted.failed": ({ message }: { message: string }) =>
    `Wiederherstellung gelöschter Dateien fehlgeschlagen: ${message}`,
  "deleted.finished": ({ summary }: { summary: string }) =>
    `Wiederherstellung gelöschter Dateien abgeschlossen: ${summary}.`,
  "deleted.header": "Gelöschte Dateien",
  "deleted.hint": "Wählen Sie synchronisierte gelöschte Dateien zum Wiederherstellen aus.",
  "deleted.loading": "Gelöschte Dateien werden geladen...",
  "deleted.previewFailed": ({ message }: { message: string }) =>
    `Vorschau gelöschter Dateien fehlgeschlagen: ${message}`,
  "deleted.purgeConfirm": ({ count }: { count: number }) =>
    `Versionsverlauf für ${count === 1 ? "eine ausgewählte gelöschte Datei" : `${count} ausgewählte gelöschte Dateien`} unwiderruflich entfernen? Diese Dateien verschwinden aus den gelöschten Dateien und können nicht mehr angezeigt oder wiederhergestellt werden.`,
  "deleted.purgeFailed": ({ message }: { message: string }) =>
    `Endgültiges Entfernen gelöschter Dateien fehlgeschlagen: ${message}`,
  "deleted.purgeSelected": "Auswahl unwiderruflich entfernen",
  "deleted.purgeSelectedCount": ({ count }: { count: number }) =>
    `Auswahl unwiderruflich entfernen (${count})`,
  "deleted.purgeFinished": ({ summary }: { summary: string }) =>
    `Endgültiges Entfernen gelöschter Dateien abgeschlossen: ${summary}.`,
  "deleted.purgedCount": ({ count }: { count: number }) => `${count} entfernt`,
  "deleted.restoreLimit": ({ count }: { count: number }) =>
    `Stellen Sie höchstens ${count} gelöschte Dateien auf einmal wieder her.`,
  "deleted.restoreSelected": "Auswahl wiederherstellen",
  "deleted.restoreSelectedCount": ({ count }: { count: number }) =>
    `Auswahl wiederherstellen (${count})`,
  "deleted.restoredCount": ({ count }: { count: number }) => `${count} wiederhergestellt`,
  "deleted.failedCount": ({ count }: { count: number }) => `${count} fehlgeschlagen`,
  done: "Fertig",
  "diagnostics.header": "Sync-Diagnose",
  "diagnostics.open": "Logs anzeigen und kopieren",
  "diagnostics.title": "Sync-Diagnose",
  "diagnostics.copy": "Logs kopieren",
  "diagnostics.copied": "Sync-Logs in die Zwischenablage kopiert.",
  "diagnostics.copyFailed":
    "Sync-Logs konnten nicht kopiert werden. Markieren Sie den Text und kopieren Sie ihn manuell.",
  "diagnostics.clear": "Logs leeren",
  "diagnostics.clearFailed": "Gespeicherte Sync-Protokolle konnten nicht gelöscht werden.",
  "diagnostics.cleared": "Sync-Logs geleert.",
  "diagnostics.empty": "Es wurden keine Sync-Diagnosen aufgezeichnet.",
  "excluded.availableEmpty": "Derzeit können keine Ordner ausgeschlossen werden.",
  "excluded.count": ({ count }: { count: number }) =>
    `${count} Ordner auf diesem Gerät ausgeschlossen.`,
  "excluded.folderDesc": "Auf diesem Gerät von der Synchronisierung ausgeschlossen.",
  "excluded.header": "Ausgeschlossene Ordner",
  "excluded.inherited": ({ parent }: { parent: string }) => `Geerbt von „${parent}“.`,
  "excluded.none": "Keine ausgeschlossenen Ordner auf diesem Gerät.",
  "excluded.remove": "Entfernen",
  "excluded.selectHint":
    "Wählen Sie Ordner, die von diesem Gerät nie synchronisiert werden sollen.",
  "fileSync.audioDesc": "Audioanhänge auf diesem Gerät synchronisieren.",
  "fileSync.header": "Dateisynchronisierung",
  "fileSync.hint":
    "Wählen Sie aus, welche Dateien dieses Gerät hoch- und herunterlädt. Beim Ausschließen einer Datei bleiben vorhandene Kopien auf diesem Gerät und auf dem Server erhalten.",
  "fileSync.imagesDesc": "Bildanhänge auf diesem Gerät synchronisieren.",
  "fileSync.other": "Andere Dateitypen",
  "fileSync.otherDesc": "Weitere Nicht-Markdown-Dateitypen auf diesem Gerät synchronisieren.",
  "fileSync.pdfDesc": "PDF-Anhänge auf diesem Gerät synchronisieren.",
  "fileSync.videosDesc": "Videoanhänge auf diesem Gerät synchronisieren.",
  "hiddenFolders.availableEmpty": "Es wurden keine auswählbaren versteckten Ordner gefunden.",
  "hiddenFolders.count": ({ count }: { count: number }) =>
    `${count} versteckte Ordner auf diesem Gerät einbezogen.`,
  "hiddenFolders.folderDesc": "Auf diesem Gerät in die Synchronisierung einbezogen.",
  "hiddenFolders.header": "Versteckte Ordner",
  "hiddenFolders.inherited": ({ parent }: { parent: string }) => `Geerbt von „${parent}“.`,
  "hiddenFolders.none": "Keine versteckten Ordner auf diesem Gerät einbezogen.",
  "hiddenFolders.remove": "Entfernen",
  "hiddenFolders.selectHint":
    "Wählen Sie versteckte Ordner, die von diesem Gerät synchronisiert werden sollen.",
  images: "Bilder",
  loadMore: "Mehr laden",
  loading: "Wird geladen...",
  manage: "Verwalten",
  "network.required": "Netzwerkverbindung erforderlich",
  "network.requiredDesc": "Stellen Sie eine Internetverbindung her, um die Anmeldung zu prüfen.",
  "plugin.serverUpdate": "Server-Update",
  "plugin.serverGuide": "Anleitung zum Update",
  "plugin.retryServer": "Erneut verbinden",
  "plugin.serverUpdateRecommended": ({ deadline }: { deadline: string }) =>
    `Die Synchronisierung funktioniert weiterhin. Aktualisiere den Synch-Server bis zum ${deadline} auf die neueste Version.`,
  "plugin.serverUpdateRequired":
    "Aktualisiere den Synch-Server auf die neueste Version, um die Synchronisierung fortzusetzen.",
  "plugin.latestAvailable": "Aktualisieren Sie Synch unter Community plugins",
  "plugin.openCommunityPlugins": "Community plugins öffnen",
  "plugin.updateAvailable": "Update verfügbar",
  "plugin.updateAvailableDesc": ({ version }: { version: string }) =>
    `Synch ${version} ist verfügbar. Aktualisieren Sie es unter Community plugins.`,
  "plugin.updateRequired": "Update erforderlich",
  "plugin.updateRequiredStatus": "Update erforderlich.",
  preview: "Vorschau",
  "preview.loading": "Vorschau wird geladen...",
  refresh: "Aktualisieren",
  refreshing: "Wird aktualisiert...",
  save: "Speichern",
  "server.descDefault": "Aktivieren Sie dies nur, wenn Sie einen eigenen Synch-Server betreiben.",
  "server.descDisconnectVault": "Trennen Sie das aktuelle Vault, bevor Sie den Server ändern.",
  "server.descFinishSignIn":
    "Schließen Sie die Anmeldung ab oder brechen Sie sie ab, bevor Sie den Server ändern.",
  "server.heading": "Server",
  "server.mode": "Selbst gehosteten Server verwenden",
  "server.placeholder": "https://sync.example.com",
  "server.saved": "Server-URL gespeichert.",
  "server.savedCloud": "Standardserver ausgewählt.",
  "server.saveFailed": ({ message }: { message: string }) =>
    `Servereinstellungen konnten nicht gespeichert werden: ${message}`,
  "server.version": "Serverversion",
  "server.versionUnknown": "Unbekannt",
  "server.url": "URL des selbst gehosteten Servers",
  "server.urlDesc": "Geben Sie die URL des von Ihnen betriebenen Synch-Servers ein.",
  "status.openConflicts": "Konflikte öffnen",
  "status.openSettings": "Synch-Einstellungen öffnen",
  "status.storageAlmostFull": "Synch-Speicher ist fast voll.",
  "storage.checking": "Speichernutzung wird geprüft...",
  "storage.label": "Speicher",
  "storage.needsMore": "Für die Synchronisierung wird mehr Speicher benötigt.",
  "storage.needsMoreWithUsage": ({ usage }: { usage: string }) =>
    `${usage} — Für die Synchronisierung wird mehr Speicher benötigt.`,
  "storage.warning": ({ usage }: { usage: string }) => `Speicher fast voll: ${usage}`,
  "storage.quotaExceeded": "Speicherkontingent überschritten. Die Synchronisierung wurde pausiert.",
  "subscription.canceling": ({ plan, periodEnd }: { plan: string; periodEnd: string }) =>
    `${plan}. Aktueller Zeitraum endet ${periodEnd}.`,
  "subscription.checking": "Abonnement wird geprüft...",
  "subscription.currentPlan": ({ plan }: { plan: string }) => plan,
  "subscription.failed": "Abonnementstatus konnte nicht geladen werden.",
  "subscription.freePlan": "Sync Free",
  "subscription.label": "Abonnement",
  "subscription.manage": "Abonnement verwalten",
  "subscription.starterPlan": "Sync Starter",
  "subscription.upgrade": "Upgrade",
  "sync.connectRemoteVault": "Verbinden Sie ein Remote-Vault, um die Synchronisierung zu starten.",
  "sync.cursorMismatch":
    "Die Synchronisierung wurde pausiert, weil der Sync-Verlauf dieses Geräts nicht mehr mit dem Remote-Vault übereinstimmt. Um fortzufahren, trennen Sie das Remote-Vault in den Synch-Einstellungen und verbinden Sie es erneut.",
  "sync.conflictPolicy": "Konfliktbehandlung",
  "sync.conflictPolicyDesc":
    "Zuerst wird automatisch zusammengeführt. Bleibt ein Konflikt bestehen, wird eine Konfliktkopie erstellt oder die Remote-Version bevorzugt. Bei Remote-Vorrang werden lokale Änderungen im Konflikt ohne Kopie verworfen.",
  "sync.conflictPolicyCopy": "Konfliktkopie behalten (Standard)",
  "sync.conflictPolicyRemote": "Remote-Version bevorzugen",
  "sync.conflictLocalSaved": ({ path }: { path: string }) =>
    `Sync-Konflikt erkannt. Ihre lokalen Änderungen wurden in „${path}“ gespeichert.`,
  "sync.conflictRemoteKept": ({ path }: { path: string }) =>
    `Sync-Konflikt für „${path}“ erkannt. Die Remote-Version wird behalten.`,
  "sync.incompatiblePathBlocked":
    "Der Pfad dieser Datei ist nicht kompatibel und kann nicht synchronisiert werden. Benennen Sie die Datei oder den Ordner um.",
  "sync.incompatiblePathBlockedCount": ({ count }: { count: number }) =>
    `${count === 1 ? "1 Datei hat" : `${count} Dateien haben`} einen inkompatiblen Pfad.`,
  "sync.runtimeUnavailable":
    "Die Synchronisierung konnte nicht gestartet werden. Starte Obsidian neu, um es erneut zu versuchen.",
  "sync.label": "Synchronisierung",
  "sync.now": "Jetzt synchronisieren",
  "sync.frequency": "Sync-Häufigkeit",
  "sync.frequencyDesc":
    "Wählen Sie, wie oft lokale und Remote-Änderungen synchronisiert werden. Periodische Synchronisierung reduziert Speicheroperationen, verzögert Änderungen auf anderen Geräten aber.",
  "sync.frequencyRealtime": "Echtzeit",
  "sync.frequency30Seconds": "Alle 30 Sekunden",
  "sync.frequency1Minute": "Jede Minute",
  "sync.frequency3Minutes": "Alle 3 Minuten",
  "sync.frequency5Minutes": "Alle 5 Minuten",
  "sync.frequency10Minutes": "Alle 10 Minuten",
  "sync.frequency15Minutes": "Alle 15 Minuten",
  "sync.frequency20Minutes": "Alle 20 Minuten",
  "sync.frequency30Minutes": "Alle 30 Minuten",
  "sync.pathCollision": ({ path }: { path: string }) =>
    `Sync-Pfadkollision erkannt. Die Remote-Datei wurde in „${path}“ gespeichert.`,
  "sync.rollbackDetected": ({ path }: { path: string }) =>
    `Der Sync-Server hat eine veraltete Version von „${path}“ gesendet. Sie wurde ignoriert, um neuere Änderungen nicht zu überschreiben.`,
  "sync.unavailable":
    "Die Synchronisierung ist momentan nicht verfügbar. Verbinde dich später erneut.",
  "sync.localEditsPreserved": "Deine lokalen Änderungen bleiben erhalten.",
  "sync.paused": "Synchronisierung pausiert",
  "sync.start": "Synchronisierung starten",
  "sync.state.attention_needed": "Aufmerksamkeit erforderlich",
  "sync.state.not_ready": "nicht bereit",
  "sync.state.offline": "offline",
  "sync.state.paused": "pausiert",
  "sync.state.server_paused":
    "Für Serverreparatur pausiert. Deine lokalen Änderungen bleiben erhalten.",
  "sync.state.pending": "wartet auf Sync",
  "sync.state.reconciling": "Änderungen werden geprüft",
  "sync.state.reconnecting": "verbindung wird wiederhergestellt",
  "sync.state.syncing": "synchronisiert",
  "sync.state.up_to_date": "aktuell",
  "sync.status": ({ label, percent }: { label: string; percent: number }) => `${label} ${percent}%`,
  "sync.disconnect": "Trennen",
  "sync.pauseSaveFailed":
    "Die Synchronisierung ist pausiert. Obsidian konnte die Änderung nicht speichern. Nach einem Neustart kann die Synchronisierung wieder starten.",
  "sync.retryPauseSave": "Pause erneut speichern",
  "sync.stop": "Synchronisierung stoppen",
  "vault.backupConfirm": "Ich habe ein Backup erstellt, Vault anlegen",
  "vault.backupHeader": "Sichern Sie Ihr Vault",
  "vault.backupHint": "Sichern Sie Ihr Vault, bevor Sie fortfahren.",
  "vault.backupRisk":
    "Das Erstellen eines Remote-Vaults kann die Dateistruktur oder den Sync-Zustand dieses lokalen Obsidian-Vaults beeinflussen.",
  "vault.confirmPassword": "Passwort bestätigen",
  "vault.confirmPasswordDesc": "Geben Sie dasselbe Passwort erneut ein.",
  "vault.connect": "Vault verbinden",
  "vault.create": "Vault erstellen",
  "vault.createHeader": "Vault erstellen",
  "vault.createHint":
    "Verschlüsseln Sie Ihre Notizen auf diesem Gerät mit einem Vault-Passwort. Bewahren Sie dieses Passwort sicher auf, da ein vergessenes Passwort nicht wiederhergestellt werden kann.",
  "vault.disconnect": "Vault trennen",
  "vault.manage": "Vault-Verwaltung",
  "vault.manageDesc": "Remote-Vaults für Ihr Konto verwalten.",
  "vault.manageRemote": "Remote-Vaults verwalten",
  "vault.name": "Vault-Name",
  "vault.nameDesc": "Ein Anzeigename für dieses Vault.",
  "vault.namePlaceholder": "Persönlich",
  "vault.nameRequired": "Vault-Name ist erforderlich.",
  "vault.noVaults": "Für dieses Konto existiert noch kein Vault.",
  "vault.hidePassword": "Passwort ausblenden",
  "vault.password": "Passwort",
  "vault.passwordConfirmPlaceholder": "Vault-Passwort wiederholen",
  "vault.passwordDescCreate":
    "Mindestens 12 Zeichen. Wenn Sie dieses Passwort vergessen, kann Synch Ihre verschlüsselten Daten nicht wiederherstellen.",
  "vault.passwordMismatch": "Passwörter stimmen nicht überein.",
  "vault.passwordRequired": "Passwort ist erforderlich.",
  "vault.passwordNoOuterSpaces": "Das Passwort darf nicht mit Leerzeichen beginnen oder enden.",
  "vault.passwordMinLength": ({ count }: { count: number }) =>
    `Das Passwort muss mindestens ${count} Zeichen haben.`,
  "vault.passwordMaxLength": ({ count }: { count: number }) =>
    `Das Passwort darf höchstens ${count} Zeichen haben.`,
  "vault.passwordTooWeak":
    "Das Passwort ist zu leicht zu erraten. Verwenden Sie eine längere Passphrase.",
  "vault.passwordRepeated": "Das Passwort darf nicht aus einem wiederholten Zeichen bestehen.",
  "vault.passwordSequence": "Das Passwort darf keine einfache Zeichenfolge sein.",
  "vault.passwordPlaceholder": "Vault-Passwort eingeben",
  "vault.setting": "Vault",
  "vault.showPassword": "Passwort anzeigen",
  "vault.viewDeletedFiles": "Gelöschte Dateien anzeigen",
  "vault.deletedFilesDesc": "Synchronisierte Dateien prüfen, die aus diesem Vault gelöscht wurden.",
  "vault.disconnected": ({ label }: { label: string }) =>
    `Vault ${label} wurde von diesem Gerät getrennt.`,
  "vault.connected": ({ label }: { label: string }) =>
    `Vault ${label} wurde auf diesem Gerät verbunden.`,
  "vault.createdConnected": ({ label }: { label: string }) =>
    `Vault ${label} wurde erstellt und verbunden.`,
  "vault.loaded": ({ label }: { label: string }) =>
    `Vault ${label} wurde auf diesem Gerät geladen.`,
  "vault.notActive": "Ein Vault ist auf diesem Gerät gespeichert, aber nicht aktiv.",
  "vault.notConfigured": "Auf diesem Gerät ist kein Vault konfiguriert.",
  "vault.remoteAccessUnavailable":
    "Der Zugriff auf das Remote-Vault ist nicht mehr verfügbar. Synch hat dieses Obsidian-Vault getrennt.",
  "vault.remoteRemoved":
    "Das Remote-Vault wurde entfernt. Synch hat dieses Obsidian-Vault getrennt.",
  "vault.showStatus": "Vault-Status anzeigen",
  "version.beforeDelete": "Vor dem Löschen",
  "version.beforeRestore": "Vor dem Wiederherstellen",
  "version.deletedState": "Gelöscht",
  "version.deleteFile": "Datei löschen",
  "version.deleteConfirm": ({ capturedAt }: { capturedAt: string }) =>
    `In der Version vom ${capturedAt} war die Datei bereits gelöscht. Die aktuelle Datei löschen und die Löschung mit den anderen Geräten synchronisieren?`,
  "version.fileDeleted": "Löschung synchronisiert.",
  "version.dirty": "Synchronisieren Sie lokale Änderungen, bevor Sie wiederherstellen.",
  "version.displayText": "Synch-Versionsverlauf",
  "version.empty": "Kein Versionsverlauf für diese Datei.",
  "version.header": "Versionsverlauf",
  "version.diffAdded": "Aktuelle Datei",
  "version.diffNoChanges": "Keine Unterschiede zur aktuellen Datei.",
  "version.diffRemoved": "Ausgewählte Version",
  "version.loadingHistory": "Verlauf wird geladen...",
  "version.manual": "Manuell",
  "version.openSyncedFile": "Öffnen Sie eine synchronisierte Datei, um ihren Verlauf anzuzeigen.",
  "version.previewCopy": "Kopieren",
  "version.previewCopied": "Versionstext in die Zwischenablage kopiert.",
  "version.previewCopyFailed": "Versionstext konnte nicht kopiert werden.",
  "version.previewDiff": "Unterschiede",
  "version.previewFullText": "Volltext",
  "version.previewHeader": "Versionsvorschau",
  "version.previewFailed": ({ message }: { message: string }) =>
    `Versionsvorschau fehlgeschlagen: ${message}`,
  "version.restore": "Wiederherstellen",
  "version.restoreConfirm": ({ capturedAt }: { capturedAt: string }) =>
    `Version vom ${capturedAt} wiederherstellen?`,
  "version.restoreFailed": ({ message }: { message: string }) =>
    `Wiederherstellen der Version fehlgeschlagen: ${message}`,
  "version.restored": "Version wiederhergestellt.",
  "version.syncFirst": "Zuerst synchronisieren",
  "version.viewHistory": "Versionsverlauf anzeigen",
  "error.detail": ({ context, message }: { context: string; message: string }) =>
    `${context}: ${message}`,
  "error.unknownCode": ({ context, code }: { context: string; code: string }) =>
    `${context}. (Fehlercode: ${code})`,
  "error.code.sync_paused":
    "Die Vault-Synchronisierung ist vorübergehend für eine Serverreparatur pausiert. Deine lokalen Änderungen bleiben erhalten. Versuche später in den Synch-Einstellungen, die Verbindung erneut herzustellen.",
  "error.code.sharing_suspended":
    "Die Synchronisierung geteilter Vaults ist pausiert, bis die Organisation Sync Plus verlängert.",
  "error.code.quota_exceeded":
    "Speicherlimit überschritten. Entferne gelöschte Dateien oder führe in den Synch-Einstellungen ein Upgrade durch.",
  "error.code.vault_limit_exceeded":
    "Dein aktueller Tarif hat das Limit für Remote-Vaults erreicht. Lösche einen nicht genutzten Vault oder führe ein Upgrade durch.",
  "error.code.vault_access_denied":
    "Der Zugriff auf diesen Remote-Vault ist nicht mehr verfügbar. Prüfe deine Berechtigungen oder verbinde dich in den Synch-Einstellungen neu.",
  "error.autoSync": "Automatische Synchronisierung fehlgeschlagen",
  "error.autoSyncInitialization":
    "Initialisierung der automatischen Synchronisierung fehlgeschlagen",
  "error.autoSyncResume": "Automatische Synchronisierung konnte nicht fortgesetzt werden",
  "error.hiddenFolderScan": "Scan versteckter Ordner fehlgeschlagen",
  "error.localSyncStateReset": "Zurücksetzen des lokalen Sync-Zustands fehlgeschlagen",
  "error.localSyncStoreInitialization": "Initialisierung des lokalen Sync-Speichers fehlgeschlagen",
  "error.pluginSettingsInitialization": "Initialisierung der Plugin-Einstellungen fehlgeschlagen",
  "error.syncEventHandling": "Verarbeitung des Sync-Ereignisses fehlgeschlagen",
  "error.syncFileRuleUpdate": "Aktualisierung der Sync-Dateiregeln fehlgeschlagen",
  "error.vaultConnection": "Vault-Verbindung fehlgeschlagen",
  "error.vaultCreation": "Vault-Erstellung fehlgeschlagen",
  "error.vaultDisconnect": "Trennen des Vaults fehlgeschlagen",
  "error.vaultRestore": "Vault-Wiederherstellung fehlgeschlagen",
  "conflict.viewName": "Konflikte",
  "conflict.header": "Sync-Konflikte",
  "status.conflicts": ({ count }: { count: number }) =>
    `${count} Konflikt${count === 1 ? "" : "e"}`,
  "vault.openVersionHistory": "Versionsverlauf öffnen",
  "vault.versionHistoryDesc": "Frühere Versionen der aktiven Notiz prüfen und wiederherstellen.",
  "conflict.settingsCount": ({ count }: { count: number }) =>
    `${count} ungelöste Konfliktkopie${count === 1 ? "" : "n"}`,
  "conflict.settingsEmpty": "Keine ungelösten Konfliktkopien.",
  "conflict.openPane": "Konfliktansicht öffnen",
  "conflict.empty":
    "Keine Konfliktkopien gefunden. Synch speichert Konfliktkopien im selben Ordner wie die Originaldateien.",
  "conflict.loading": "Konfliktkopien werden gesucht...",
  "conflict.count": ({ count }: { count: number }) =>
    `${count} Konfliktkopie${count === 1 ? "" : "n"}`,
  "conflict.copyPath": ({ path }: { path: string }) => `Kopie: ${path}`,
  "conflict.originalPath": ({ path }: { path: string }) => `Original: ${path}`,
  "conflict.originalMissing":
    "Die Originaldatei existiert nicht mehr. Beim Auflösen wird sie neu erstellt.",
  "conflict.sizeDifference": ({
    copySize,
    originalSize,
  }: {
    copySize: string;
    originalSize: string;
  }) => `Kopie ${copySize} · Original ${originalSize}`,
  "conflict.keepOriginal": "Original behalten",
  "conflict.keepCopy": "Kopie behalten",
  "conflict.merge": "Automatisch zusammenführen",
  "conflict.mergeUnavailable":
    "Beide Versionen schreiben dieselben Zeilen um und können daher nicht automatisch zusammengeführt werden. Bitte eine Version wählen.",
  "conflict.mergeAvailable":
    "Diese Kopie ergänzt das Original nur, daher kann sie sicher zusammengeführt werden.",
  "conflict.resolve": "Auflösen",
  "conflict.resolveKeepOriginal": ({ path }: { path: string }) =>
    `Original „${path}“ behalten und diese Konfliktkopie verwerfen?`,
  "conflict.resolveKeepCopy": ({ path }: { path: string }) =>
    `„${path}“ durch diese Konfliktkopie ersetzen?`,
  "conflict.resolveMerge": ({ path }: { path: string }) =>
    `Beide Versionen in „${path}“ zusammenführen und die Konfliktkopie entfernen?`,
  "conflict.resolveFailed": ({ message }: { message: string }) =>
    `Konflikt konnte nicht aufgelöst werden: ${message}`,
  "conflict.resolvedKeepOriginal": "Konfliktkopie verworfen.",
  "conflict.resolvedKeepCopy": "Konfliktkopie behalten.",
  "conflict.resolvedMerge": "Versionen zusammengeführt.",
  "conflict.previewHeader": "Konfliktvorschau",
  "conflict.diffLegendCopy": "Konfliktkopie",
  "conflict.diffLegendOriginal": "Original",
  "conflict.binaryNotice":
    "Diese Datei ist kein Text, daher können die Versionen nicht verglichen oder zusammengeführt werden. Bitte eine wählen.",
  "conflict.diffNoChanges": "Die beiden Versionen sind identisch.",
  "conflict.dismiss": "Ausblenden",
  "conflict.dismissHint": "Entfernt diese Kopie aus der Liste, ohne eine Datei zu ändern.",
  videos: "Videos",
};
