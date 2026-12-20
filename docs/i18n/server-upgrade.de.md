# Einen selbst gehosteten Synch-Server aktualisieren

[English](../server-upgrade.md) · [한국어](server-upgrade.ko.md) · [日本語](server-upgrade.ja.md) · Deutsch · [简体中文](server-upgrade.zh-CN.md) · [繁體中文](server-upgrade.zh-TW.md)

Prüfen Sie die Serverversion in den Synch-Einstellungen oder mit `synch status`. Ab Version **2026.12.15** erfüllt Ihr Server die Anforderung. Wenn Sie Synch Cloud nutzen, übernimmt Synch die Aktualisierung.

Während der einmonatigen Übergangsfrist können Sie trotz des Hinweises weiter synchronisieren. Aktualisieren Sie den Server bis zum angegebenen Datum oder leiten Sie diese Anleitung an die zuständige Person weiter. Plugin-Versionen, die nach der Frist erscheinen, pausieren die Synchronisierung mit älteren Servern und behalten Ihre lokalen Änderungen bei.

## Vor dem Upgrade

1. Aktualisieren Sie vor dem Server-Update das Synch-Plugin und die CLI auf allen Geräten, auf denen Sie diese nutzen. Ältere Versionen können danach möglicherweise nicht mehr synchronisieren.
2. Schließen Sie die Synchronisierung nach Möglichkeit ab und kopieren Sie noch nicht synchronisierte Dateien an einen sicheren Ort. Ist die Synchronisierung bereits pausiert, behalten Sie die Vault-Verbindung und die lokalen Änderungen bei.
3. Sichern Sie die Serverdatenbank, den Dateispeicher und die Konfiguration gemeinsam. Verwenden Sie beim Upgrade die bisherige Server-URL und denselben Speicher.

## Server aktualisieren

**Cloudflare** — Wählen Sie in Ihrem Deployment-Repository **Actions → Update Synch server → Run workflow**. Prüfen Sie in der Zusammenfassung, welche Secrets erforderlich sind und ob das Deployment erfolgreich war. Bei Konfigurationskonflikten hilft die [Anleitung für Cloudflare](../../apps/api/README.md#self-hosted-cloudflare-updates).

**Docker** — Wählen Sie die Serverversion **2026.12.15 oder neuer**. Falls Sie das Image auf eine Version festgelegt haben, aktualisieren Sie `SYNCH_IMAGE` in `.env`. Behalten Sie das bestehende Compose-Projekt und das Datenvolume bei. Führen Sie für das vorgefertigte Image diese Befehle im Projektverzeichnis aus. Passen Sie bei Bedarf den Dateinamen an.

```sh
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d
```

Wenn Sie selbst aus dem Quellcode bauen, checken Sie die gewünschte Version aus und führen Sie in `apps/api` den Befehl `docker compose up -d --build` aus. Weitere Hinweise finden Sie in der [Docker-Anleitung](../../apps/api/DOCKER.md).

## Synchronisierung prüfen

Prüfen Sie, ob der Server mit Version **2026.12.15 oder neuer** läuft. Stellen Sie die Verbindung wieder her und starten Sie die Synchronisierung. Der Hinweis sollte verschwinden und eine Testnotiz auf einem zweiten Gerät ankommen. Bleibt die Synchronisierung pausiert, prüfen Sie die Server-URL und die laufende Version. Geräte, die bereits mit dem aktualisierten Server verbunden waren, pausieren die Synchronisierung, wenn der Server auf eine Version vor 2026.12.15 zurückgesetzt wird.
