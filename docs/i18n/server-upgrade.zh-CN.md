# 更新自托管的 Synch 服务器

[English](../server-upgrade.md) · [한국어](server-upgrade.ko.md) · [日本語](server-upgrade.ja.md) · [Deutsch](server-upgrade.de.md) · 简体中文 · [繁體中文](server-upgrade.zh-TW.md)

在 Synch 设置中查看服务器版本，或运行 `synch status`。如果版本为 **2026.12.15 或更高版本**，服务器已满足要求。Synch Cloud 用户无需自行更新服务器。

即使看到更新提示，在一个月的宽限期内仍可继续同步。请在提示中的截止日期前更新服务器，或将本指南转发给管理员。宽限期结束后发布的插件会暂停与旧版服务器的同步，并保留本地更改。

## 升级前的准备

1. 更新服务器前，请将每台设备上使用的 Synch 插件和 CLI 更新至最新版。服务器更新后，旧版插件或 CLI 可能无法继续同步。
2. 尽量先完成同步，并单独备份尚未同步的文件。如果同步已暂停，请保留仓库连接和本地更改。
3. 一并备份服务器数据库、文件存储和配置。升级时沿用原来的服务器地址和存储。

## 升级服务器

**Cloudflare** — 在部署仓库中选择 **Actions → Update Synch server → Run workflow**。查看运行摘要，确认所需的密钥已配置且部署成功。若配置冲突，请参阅 [Cloudflare 更新说明](../../apps/api/README.md#self-hosted-cloudflare-updates)。

**Docker** — 选择服务器版本 **2026.12.15 或更高版本**。如果固定了镜像版本，请更新 `.env` 中的 `SYNCH_IMAGE`。保留现有的 Compose 项目和数据卷。使用预构建镜像时，请在项目目录中运行以下命令。如果更改过文件名，请替换为实际文件名。

```sh
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d
```

如果从源码构建，请检出相应的发布版本，然后在 `apps/api` 目录下运行 `docker compose up -d --build`。详情请参阅 [Docker 更新说明](../../apps/api/DOCKER.md)。

## 验证同步

确认服务器正在运行 **2026.12.15 或更高版本**。重新连接并同步，确认提示已消失，且另一台设备已收到测试笔记。如果同步仍处于暂停状态，请检查服务器地址和版本。如果服务器回退到早于 2026.12.15 的版本，曾连接过更新后服务器的设备将暂停同步。
