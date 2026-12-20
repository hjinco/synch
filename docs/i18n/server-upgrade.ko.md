# 직접 운영하는 Synch 서버 업데이트하기

[English](../server-upgrade.md) · 한국어 · [日本語](server-upgrade.ja.md) · [Deutsch](server-upgrade.de.md) · [简体中文](server-upgrade.zh-CN.md) · [繁體中文](server-upgrade.zh-TW.md)

Synch 설정에서 서버 버전을 확인하거나 `synch status`를 실행하세요. Synch Cloud를 사용한다면 서버를 직접 업데이트할 필요가 없습니다.

업데이트 안내가 표시돼도 1개월의 유예 기간 동안은 계속 동기화할 수 있습니다. 안내에 표시된 기한까지 서버를 최신 버전으로 업데이트하세요. 서버를 다른 사람이 관리한다면 이 문서를 전달하세요. 유예 기간 이후에 출시되는 플러그인은 이전 버전의 서버에서 동기화를 일시 중지하고 로컬 변경 사항을 보존합니다.

## 업그레이드 전 준비

1. 가능하면 동기화를 마치고 아직 동기화되지 않은 파일은 별도로 복사하세요. 이미 동기화가 일시 중지됐다면 보관함 연결과 로컬 변경 사항을 그대로 유지하세요.
2. 서버 데이터베이스, 파일 저장소, 설정을 함께 백업하세요. 업그레이드할 때 기존 서버 주소와 저장소를 유지하세요.

## 서버 업그레이드

**Cloudflare** — 배포 저장소에서 **Actions → Update Synch server → Run workflow**를 선택하세요. 실행 요약에서 필요한 시크릿을 확인하고 배포가 성공했는지 확인하세요. 설정 충돌이 발생하면 [Cloudflare 업데이트 안내](../../apps/api/README.md#self-hosted-cloudflare-updates)를 참고하세요.

**Docker** — Synch 서버의 최신 버전을 선택하세요. 이미지 버전을 고정했다면 `.env`의 `SYNCH_IMAGE`를 변경하세요. 기존 Compose 프로젝트와 데이터 볼륨을 유지하세요. 사전 빌드 이미지를 사용한다면 프로젝트 디렉터리에서 아래 명령을 실행하세요. 파일 이름을 바꿨다면 실제 이름으로 대체하세요.

```sh
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d
```

소스에서 빌드한다면 해당 릴리스를 체크아웃한 뒤 `apps/api`에서 `docker compose up -d --build`를 실행하세요. 자세한 내용은 [Docker 업데이트 안내](../../apps/api/DOCKER.md)를 참고하세요.

## 동기화 확인

서버가 최신 버전으로 실행 중인지 확인하세요. 다시 연결하고 동기화한 뒤 안내가 사라지고 다른 기기에 테스트 노트가 도착하는지 확인하세요. 동기화가 계속 일시 중지된다면 서버 주소와 버전을 확인하세요. 서버를 지원이 끝난 버전으로 되돌리면 업데이트된 서버에 연결한 적이 있는 기기에서 동기화가 일시 중지됩니다.
