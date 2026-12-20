# 更新自行架設的 Synch 伺服器

[English](../server-upgrade.md) · [한국어](server-upgrade.ko.md) · [日本語](server-upgrade.ja.md) · [Deutsch](server-upgrade.de.md) · [简体中文](server-upgrade.zh-CN.md) · 繁體中文

在 Synch 設定中查看伺服器版本，或執行 `synch status`。如果版本為 **2026.12.15 或更新版本**，伺服器已符合需求。Synch Cloud 使用者無須自行更新伺服器。

即使看到更新提示，在一個月的寬限期內仍可繼續同步。請在提示中的截止日期前更新伺服器，或將本指南轉交給管理員。寬限期結束後發布的外掛程式會暫停與舊版伺服器的同步，並保留本機變更。

## 升級前的準備

1. 更新伺服器前，請將每部裝置上使用的 Synch 外掛程式和 CLI 更新至最新版。伺服器更新後，舊版外掛程式或 CLI 可能無法繼續同步。
2. 盡可能先完成同步，並另外備份尚未同步的檔案。如果同步已暫停，請保留儲存庫連線和本機變更。
3. 一併備份伺服器資料庫、檔案儲存空間和設定。升級時沿用原有的伺服器網址和儲存空間。

## 升級伺服器

**Cloudflare** — 在部署用的 GitHub 儲存庫中選擇 **Actions → Update Synch server → Run workflow**。查看執行摘要，確認已設定必要的密鑰且部署成功。如果設定發生衝突，請參閱 [Cloudflare 更新說明](../../apps/api/README.md#self-hosted-cloudflare-updates)。

**Docker** — 選擇伺服器版本 **2026.12.15 或更新版本**。如果已固定映像檔版本，請更新 `.env` 中的 `SYNCH_IMAGE`。保留現有的 Compose 專案和資料卷。使用預先建置的映像檔時，請在專案目錄中執行以下指令。如果曾變更檔名，請換成實際的檔名。

```sh
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d
```

如果從原始碼建置，請先簽出對應的發行版本，再於 `apps/api` 目錄執行 `docker compose up -d --build`。詳情請參閱 [Docker 更新說明](../../apps/api/DOCKER.md)。

## 驗證同步

確認伺服器正在執行 **2026.12.15 或更新版本**。重新連線並同步，確認提示已消失，且另一部裝置已收到測試筆記。如果同步仍暫停，請檢查伺服器網址和版本。如果伺服器退回到 2026.12.15 之前的版本，曾連線至更新後伺服器的裝置將暫停同步。
