# Rust sync-runtime 리팩터링 계획

2026-12-12 · 조사 기준 `be618139` · 대상 [crates/sync-runtime](../crates/sync-runtime/)

이 문서의 실행 경로와 이행 순서는 위 커밋을 기준으로 작성했다. 구현 결과는 문서 끝에 기록했다.

**첫 변경은 스캔의 실행 책임을 런타임으로 모으는 것이다.** 지금은 Rust 엔진이 호스트에 스캔을 요청하고, 네이티브와 Wasm 호스트가 각각 엔진 큐에 다시 작업을 넣는다. 새 구조에서는 엔진이 요청을 접수하고 당시의 볼트를 고정한 다음, 호스트에서 파일 목록을 열어 같은 스캔을 수행한다. 이 경로에서 접수·취소 규칙을 먼저 입증하면 push의 서버 응답 처리, pull의 파일 적용·복구처럼 되돌리기 어려운 작업으로 경계를 확장할 수 있다.

## 현재 실행 경로와 바꿀 이유

| 경로 | 현재 책임과 변경 비용 |
| --- | --- |
| 플러그인과 CLI | Obsidian의 어댑터 → TypeScript `SyncRuntime` → Wasm `Run`, CLI의 `synchronize` → 네이티브 `Run`이 같은 Rust 엔진을 쓴다. 플러그인은 JS 콜백, Vault API, IndexedDB를 상대하고 CLI는 로컬 executor, 파일시스템, SQLite를 상대한다. 엔진 진입점을 변경하면 두 호스트를 같은 단계에서 옮겨야 한다. [플러그인](../apps/obsidian-plugin/src/adapters/sync-runtime.ts) · [TS 진입점](../packages/sync-runtime/src/runtime.ts) · [Wasm](../crates/sync-runtime-wasm/src/application.rs) · [CLI](../apps/cli/src/main.rs) · [네이티브 세션](../crates/sync-native/src/session/lifecycle.rs) |
| 요청 → 스캔 → 저장 | `scan_cycle` → `ApplicationHost::scan_files_for_sync` → `LocalHost::queue_scan` → 호스트의 `scan_files` → `SyncRuntime::scan` → `Operations::reconcile`. 누가 스캔을 합치고, 큐 순서를 예약하고, 낡은 listing을 다시 여는지 알려면 양쪽 구현을 따라가야 한다. 일반 FIFO의 `Ticket::run(rename, recover, work)`까지 이름 변경 시 복구 순서를 결정한다. [요청 처리](../crates/sync-runtime/src/application.rs) · [큐 진입](../crates/sync-runtime/src/operations/local.rs) · [FIFO](../crates/sync-runtime/src/scheduler/queue.rs) · [네이티브 파일 작업](../crates/sync-native/src/session/local.rs) · [Wasm 스캔](../crates/sync-runtime-wasm/src/operations/scan.rs) |
| 연결 → push → 수락 응답 | `TransferHost::runtime`에서 엔진을 다시 얻는다. `SyncRuntime::push`는 scan·replay·호스트 설정 조회·작업공간 생성 사이에 연결을 검사한다. 전송 전에는 파일 선택 규칙도 유효해야 한다. 서버가 이미 수락한 뒤에는 같은 볼트에서 선택 규칙만 바뀌었다면 수락 결과를 반영해야 한다. 이 차이를 호출자가 기억해야 한다. [driver](../crates/sync-runtime/src/application/driver.rs) · [push 진입](../crates/sync-runtime/src/application/runtime.rs) · [전송·응답 정책](../crates/sync-runtime/src/push/adapter.rs) |
| 저장 행 → push 요청 → 조건부 커밋 | `Query::answer`가 행을 JSON으로 만들고 `query<T>`가 호출자 지정 타입으로 읽는다. `push/storage.rs`는 원본 JSON을 복제하고 필드를 덮어써서 후속 mutation과 비교용 스냅샷을 만든다. `File::payload`는 저장 행에서 전송할 여섯 키를 다시 고른다. 필드 하나의 의미가 바뀌면 저장·비교·전송 표현을 함께 확인해야 한다. [조회](../crates/sync-runtime/src/store/query.rs) · [스냅샷 비교](../crates/sync-runtime/src/store/rows.rs) · [push 저장](../crates/sync-runtime/src/push/storage.rs) · [조건부 트랜잭션](../crates/sync-runtime/src/store/ops.rs) |
| 원격 변경 → 볼트 적용 → 복구 | pull은 경로와 엔트리 소유권이 겹치는 변경을 그룹으로 묶는다. `Application::build`가 쓰기 목록과 잠금·디스크 사전조건·watcher 억제 경로·정리 대상을 조합하고, `execute`가 이를 해석한다. 복구는 따로 저장된 intent와 실제 파일을 읽어 다음 동작을 결정한다. 새 파일 연산을 추가할 때 어느 경로를 보호하고 어느 시점부터 재실행할 수 있는지 여러 목록에서 맞춰야 한다. [그룹 구성](../crates/sync-runtime/src/pull/groups.rs) · [적용 계획](../crates/sync-runtime/src/pull/application.rs) · [실행과 보상](../crates/sync-runtime/src/pull/execute.rs) · [저널 재생](../crates/sync-runtime/src/recovery/journal.rs) |

현재의 분리는 활용할 가치가 있다. `Schedule`은 다음 작업을 결정하고, `Coordinator`는 한 저장소에서 겹치는 경로와 엔트리를 함께 잠그며, `store::Plan`은 트랜잭션 안에서 읽은 행으로 쓸 내용을 동기적으로 결정한다. 이 세 책임은 서로 다른 속도로 변한다. 기존 아키텍처 테스트는 최상위 모듈 간 명시적 참조의 순환을 검사한다. 엔진에서 호스트 구현을 거쳐 다시 엔진으로 돌아오는 실행 경로는 이 검사에 나타나지 않는다. [스케줄러](../crates/sync-runtime/src/scheduler.rs) · [소유권 조정](../crates/sync-runtime/src/coordinator.rs) · [저장 계약](../crates/sync-runtime/src/store.rs) · [아키텍처 검사 범위](../crates/sync-runtime/tests/architecture.rs)

## 목표 설계

### 1. 작업을 접수한 엔진이 끝까지 실행한다

공개 `SyncRuntime`을 조립 지점으로 둔다. 내부의 작업별 함수는 엔진 전체를 돌려주는 호스트 대신 **접수한 작업의 상태와 그 작업에 필요한 I/O**를 받는다. 예를 들어 스캔의 입력은 연결된 저장소, 해당 저장소의 coordinator, 규칙 유효성 검사, listing을 여는 함수다. 스캔 병합·replay 순서·재시도 결정은 Rust가 맡고, 파일 핸들의 생명주기·경로 해석·상태 알림은 각 호스트가 맡는다. 네이티브에서 future가 drop되거나 JS 알림이 동기적으로 다른 요청을 넣어도 큐 순번이 보존돼야 한다. [로컬 작업](../crates/sync-runtime/src/operations/local.rs) · [수동·시작 요청 병합](../crates/sync-runtime/src/application/requests.rs)

| 상태의 소유자 | 얻는 시점 | 유효성을 요구하는 작업 |
| --- | --- | --- |
| 볼트 연결 | attach 완료 후 store, coordinator, store epoch를 함께 캡처 | 모든 저장소 읽기·쓰기. 같은 핸들을 분리했다가 다시 붙여도 이전 작업은 새 연결에 쓸 권한을 잃는다. 같은 논리 저장소의 미완료 작업과 잠금은 계속 조정한다. |
| 파일 작업 | 위 연결에 현재 규칙 버전과 deferred 지원 여부를 결합 | 스캔, 파일 선택, 전송 직전 검사. 설정 조회는 호스트 재진입을 허용하므로 콜백 뒤에도 검사한다. 최초 명시적 무효화 전에는 설정이 조용히 바뀔 수 있다는 기존 동작을 보존한다. |
| 스케줄러 실행과 소켓 | 실행을 시작하거나 소켓을 열 때 | 늦은 push 완료가 재시작한 배치를 소비하지 않게 한다. history와 pull-only의 취소 범위를 유지한다. 종료는 신규 접수를 닫고 진행 중인 쓰기가 끝난 뒤 저장소를 닫는다. |

한 종류의 취소 토큰으로 합치면 수락된 push를 설정 변경 때문에 잃거나, 예전 소켓의 응답을 새 볼트에 반영할 수 있다. 기존 `StoreWatch`, `FileVersion`, 실행 세대를 각 범위에서 재사용한다. 최초 attach는 별도 과정이다. 원격 볼트 식별 검증과 상태 발행이 성공한 뒤에만 연결을 공개하고, 같은 핸들의 동시 attach가 자원을 양쪽에서 닫지 않게 한다. [현재 유효성 검사](../crates/sync-runtime/src/operations/execution.rs) · [볼트 바인딩](../crates/sync-runtime/src/application/vault.rs) · [종료 순서](../crates/sync-runtime/src/application/lifecycle.rs)

### 2. 영속 상태, 인증된 작업, 전송 형식을 구분한다

첫 대상은 push 수락 처리다. 저장소가 주는 **비교용 원본 스냅샷**과 수락 정책이 읽는 **도메인 값**은 역할이 다르다. `store`가 typed 조회·변경 연산을 제공하고, push는 원본을 보존한 채 현재 mutation에 수락 결과를 적용할지, 더 최근의 편집을 새 리비전에 맞춰 다시 준비할지 결정한다. 첫 이행에서는 기존 스냅샷 비교를 저장소 내부에 캡슐화한다. 타입 비교가 누락 필드와 숫자 표현까지 기존 비교와 동등하다는 fixture를 확보한 뒤 교체한다. `dirty` 생략은 유지, 명시적 null은 해제, 객체는 교체다. `clear_dirty`가 명시된 기존 입력도 함께 검증한다. [저장 변경 연산](../crates/sync-runtime/src/store/ops.rs) · [수락 정책](../crates/sync-runtime/src/push/acceptance.rs)

대기 행에서 인증이 끝난 파일을 만드는 시점과 전송 직전 재검사를 구분한다. 배치에서는 파일, 검증된 요청, 응답 식별자의 대응을 보존한다. 서버 요청 타입에는 `mutationId`, `entryId`, `op`, `baseRevision`, `blobId`, `encryptedMetadata`만 정의한다. 로컬 경로와 평문 해시는 로컬 정책에서 쓴다. 수락 기록과 선택된 암호문 merge base는 기존처럼 하나의 DB 트랜잭션에서 쓴다. SQLite와 IndexedDB 모두 같은 `Plan::decide`를 사용하며, IndexedDB 트랜잭션 중에는 비동기 암호화나 호스트 콜백을 기다리지 않는다. [파일과 요청의 대응](../crates/sync-runtime/src/push/service/batch.rs) · [저장소 계약](../crates/sync-runtime/src/store.rs) · [Wasm 저장소](../crates/sync-runtime-wasm/src/store.rs) · [SQLite 저장소](../crates/sync-native/src/store.rs)

### 3. pull의 복구 단위를 경로·엔트리 의존 그룹으로 표현한다

기존 그룹 구성과 순서를 출발점으로 삼는다. 준비된 그룹은 **무엇을 읽어서 결정했는지**, **어떤 파일과 엔트리를 바꿀지**, **어디부터 재시도할 수 있는지**를 함께 갖는다. 각 연산이 접근할 경로·엔트리와 watcher 억제 범위를 선언하고 그룹이 이를 모은다. 읽기 전용 사전조건, 양도되는 기존 소유자, 실행 중 정해지는 충돌 사본 경로도 별도로 포함한다. 그룹 실행기는 coordinator 잠금을 얻고 파일 상태를 재검사한 뒤에만 쓰기 단계로 진입한다. 준비는 예산 안에서 병렬로 진행하고 적용은 기존 manifest 순서를 따른다. [준비](../crates/sync-runtime/src/pull/preparation.rs) · [잠금과 적용 순서](../crates/sync-runtime/src/pull/window.rs)

| 중단 지점 | 그룹 실행기의 책임 |
| --- | --- |
| 쓰기 시작 전 | 사전조건이 낡았으면 기존 재시도 한도 안에서 다시 읽고 계획한다. 충돌 사본 생성 등 첫 부작용이 이미 발생했다면 이 경로로 돌아가지 않는다. |
| 쓰기 도중 | 저널을 쓰는 경로에서는 durable intent를 먼저 남긴다. 조건부 쓰기가 충돌로 거절됐을 때와 오류로 부분 쓰기가 가능할 때를 구분한다. 후자는 원본·대상·현재 디스크 증거로 재생한다. 저장 행 보상은 잠긴 그룹 범위에서 하고, 순환 rename은 모든 기존 경로 소유권을 풀고 다시 잡는다. |
| 파일·행 적용 이후 | 현 구현에서 conflict/completion 알림 오류는 행 보상 경로로 가고, 그 뒤의 저널 정리 오류는 적용된 행을 유지하고 재생을 무효화한다. 이 경계를 명시적으로 모델링해 같은 관찰 결과를 낸다. 독립된 앞 그룹의 완료도 보존한다. |
| 체크포인트 직전 | 창 전체에서 빈틈없이 처리한 지점까지만 영속화한다. 타깃 엔트리 복구는 정규 pull의 빈틈을 대신 채우지 않는다. push도 연속된 수락 cursor까지만 전진한다. [체크포인트 계약](sync-cursor-checkpointing.md) |

정상 적용과 재시작 복구가 같은 조건부 쓰기·보존 판단을 호출하게 한다. 재생 시에는 기존 `Download::plan`, `Merge::plan`을 사용하고, 저장된 intent와 메모리 예약을 함께 소유하는 핸들을 넘긴다. 현재 `Journals`에서는 따로 저장한 두 `Option`을 정해진 순서로 꺼내야 한다. native의 원자적 생성과 Wasm의 선택적 지원, pull-only·atomic 쓰기 경로, merge의 별도 복구 절차를 각각 유지한다. 조건부 교체를 지원하는 호스트가 경합으로 교체를 거절하면 일반 쓰기로 덮어쓰지 않는다. [복구 판단](../crates/sync-runtime/src/recovery.rs) · [intent와 예약](../crates/sync-runtime/src/recovery/host.rs) · [조건부 설치](../crates/sync-runtime/src/recovery/write.rs) · [볼트 쓰기](../crates/sync-runtime/src/vault.rs)

### 설계 범위와 대안

- **같은 crate 안에서 수직으로 이행한다.** 새 crate를 만들어 기존 trait를 통째로 옮기면 import 방향은 강제할 수 있지만 실행 중의 엔진 재진입과 JSON 패치는 남는다. 호스트마다 한 번씩 재구현한 정책 호출을 실제로 제거한 후 Rust의 모듈 가시성으로 경계를 닫는다.
- **워크플로마다 필요한 효과만 정의한다.** 모든 I/O를 단일 명령 enum과 이벤트 루프로 바꾸면 동기 큐 예약, IndexedDB 결정 시점, 대용량 버퍼 수명까지 중앙에서 해석해야 한다. 스케줄러의 순수 전이, 저장 트랜잭션, pull 그룹에 이미 있는 결정 단위를 살린다.
- **지금의 콘텐츠·설정·이력 계약을 기준으로 구현한다.** 바이트 예약, 재시도 캐시와 transfer는 세션 자원이다. 호스트 소유 바이트를 계획 객체에 복제하면 Wasm 메모리 사용이 달라진다. 자동 설정 복원은 빈 경로에만 생성하고 수동 복원은 쓰기·삭제가 가능하다. 과거 버전 복원은 새 revision 문맥으로 메타데이터를 다시 암호화하는 원격 작업이다. 이들을 일반 파일 쓰기 하나로 합치면 중요한 사전조건을 잃는다. 블록 기반 콘텐츠 레이아웃은 별도 제안이다. [바이트 계약](../crates/sync-platform/src/lib.rs) · [메모리 설계](sync-memory-safety.md) · [설정 복원](../crates/sync-runtime/src/operations/config.rs) · [이력 복원](../crates/sync-runtime/src/history/restore.rs) · [콘텐츠 레이아웃 제안](sync-content-layout.md)

## 이행 순서와 단계별 종료 조건

각 단계는 두 호스트가 같은 경로를 사용한 상태로 병합한다. 임시 어댑터는 기존 공개 진입점에서 새 구현으로 한 방향으로 위임한다. 마지막 호출자가 옮겨진 단계에서 옛 경로를 제거한다. 한 작업을 구·신 구현 양쪽에서 실행하면 중복 전송·파일 쓰기가 생기므로 차등 비교는 순수한 결정값이나 독립된 테스트 볼트에서 수행한다.

| 순서 | 구현 범위 | 그 단계가 끝났다고 볼 증거 |
| --- | --- | --- |
| 1. 스캔 한 경로 관통 | application의 스캔 병합과 로컬 큐 예약을 연결한다. 양쪽 `Run`은 listing·상태 발행·오류 분류를 제공한다. rename 선처리 규칙을 FIFO에서 로컬 작업으로 옮긴다. 이미 받은 ticket 안에서 복구를 실행한다. | 엔진 스캔을 다시 호출하는 호스트 콜백과 `Ticket::run(rename, …)` 제거. polling 호스트의 수동 요청은 요청 이후 시작한 listing을 받고, 시작·watcher 요청은 기존처럼 병합된다. callback 재진입·취소 후 다음 작업이 진행되고 rename의 기존 엔트리 ID가 유지된다. |
| 2. 접수와 유효성 이행 | scan에서 검증한 연결 핸들을 로컬 이벤트, replay, scheduled pull/push, history, pull-only 순으로 전달한다. replay 생산자는 대기자가 취소돼도 쓰기를 마치도록 세션이 보유한다. 규칙 검사와 수락 후 연결 검사를 분리한다. | 같은 store 재연결, 설정 변경, stop/restart를 각각 재현해 늦은 결과가 어느 볼트에 쓰였는지 확인한다. 호스트의 scan/recover 왕복을 걷어내고, 종료 시 승인된 쓰기와 정리가 끝난 뒤 close/release가 수행된다. |
| 3. push 저장·전송 경계 | `Query::States`, dirty 조회와 status patch부터 typed 연산으로 옮긴다. 응답 수락·재기반화와 암호문 슬롯 선택을 양쪽 어댑터에 연결한다. wire DTO는 현재 codec에서 인코딩한다. | push 도메인 코드의 JSON 키 접근·병합 제거. 오래된 행, blocked 필드, null/생략, 중간 슬롯이 빈 배치가 기존 저장 결과와 같다. 전송 중 새 편집, 순서가 뒤집힌 응답, 수락 직후 연결 단절에서 mutation 소실·중복 revision이 없다. |
| 4. pull 그룹과 복구 이행 | 단일 다운로드 그룹부터 준비·잠금·적용·정리 결과를 분리한다. 다음으로 병합/충돌 사본, 채택·대체, 순환 rename 그룹을 옮긴다. 기존 저널 reader를 새 실행기에 연결한다. 새 on-disk 단계 필드 없이 기존 증거로 복구한다. | 그룹별 명령에서 필요한 잠금과 억제 범위를 추적할 수 있다. 중단 뒤 새 프로세스에서 원본·사본 바이트, 행, pending, 남은 저널, cursor를 확인한다. 재생 중 사용자 편집과 두 번째 재시작 후에도 편집을 보존하고 중복 사본을 만들지 않는다. |
| 5. 호출면 정리 | 네이티브·Wasm·직접 Rust 호출자를 검색해 사용처가 사라진 광범위한 host trait와 re-export를 정리한다. 진단·진행률·설정·이력은 공개 계약 테스트에서 확인한다. | Rust 빌드와 재생성한 Wasm 바인딩을 통해 두 소비자가 빌드된다. 새 파일 작업은 한 워크플로에서 접수·부작용·재시도 책임을 추적할 수 있고, 각 호스트에 같은 정책을 추가하지 않고도 테스트할 수 있다. |

첫 네 단계는 기존 행과 저널 형식을 계속 읽고 쓴다는 전제에서 개별 커밋을 되돌릴 수 있다. 이를 지키기 어려운 사례가 나오면 그 연산의 전환을 멈추고 기존 경로에서 처리한다. 영속 형식 변경이 필요하다면 구 버전이 쓴 미완료 저널, 새 버전에서 복구 후 구 버전 재실행, 다운그레이드 가능 범위를 별도로 입증한 후 진행한다.

## 검증 계획

조사 시점에 `cargo test --locked -p sync-runtime`을 실행해 **790개 통과**를 확인했다(라이브러리 739개, 통합 테스트 51개). 아래는 구현 단계에서 확인할 계약이다. 플러그인 진입점에서는 서버가 동기화를 일시 중지시켰을 때 키를 보존하고 비활성 설정을 저장하는지까지 확인한다. [플러그인 컨트롤러 테스트](../apps/obsidian-plugin/src/app/plugin-controller-runtime.test.ts) 테스트는 실제 진입점과 내구성 경계에서 관찰하고, 기존 시나리오가 놓치는 전이에만 사례를 더한다.

| 실패를 주입할 곳 | 관찰할 결과와 기존 검증 자산 |
| --- | --- |
| scan callback 재진입, 승인 대기 중 재연결, shutdown 중 쓰기 | 큐 순번, 이전 볼트의 마지막 쓰기, 새 볼트에 유입된 쓰기 유무, 취소·close 후 자원 해제. [local_work](../crates/sync-runtime/src/operations/tests/local_work.rs) · [admission](../crates/sync-runtime/src/test_support/sync/roundtrip/live/admission.rs) · [application](../crates/sync-runtime/src/test_support/sync/roundtrip/live/application.rs) |
| ACK 유실·재정렬, 선택 정책 변경, 단절 중 새 편집 | 동일 mutation 재전송이 중복 revision을 만들지 않고 최신 편집이 보존된다. 연속된 cursor만 저장한다. [drain](../crates/sync-runtime/src/test_support/sync/roundtrip/drain.rs) · [cold reopen](../crates/sync-runtime/src/test_support/sync/roundtrip/persistence.rs) · [cursor 벡터](../crates/sync-runtime/tests/decisions.rs) |
| 다운로드 부분 쓰기, merge 재생 도중 재중단, 경로 충돌, 알림·정리 실패 | 보존해야 할 파일은 이름과 바이트로, 행은 base·remote·dirty로 비교한다. 두 번째 동기화까지 확인해 중복 사본·누락된 작업을 검출한다. 원자적 생성 지원/미지원, 조건부 교체 거절, 별칭 경로도 포함한다. [merge](../crates/sync-runtime/src/test_support/sync/roundtrip/merge.rs) · [별칭](../crates/sync-runtime/src/test_support/sync/roundtrip/aliases.rs) · [Wasm 적용 실패](../packages/sync-runtime/tests/wasm/pull-failure-rollback-apply.test.ts) · [볼트 쓰기 테스트](../crates/sync-runtime/src/vault/tests.rs) |
| 잘못된 키·손상 암호문·기존 저장 행 | metadata v1의 entry/revision/op/blob ID와 blob v2의 blob ID가 인증 문맥으로 유지된다. 인증 실패 시 파일·cursor를 보존한다. 요청을 캡처해 전송 필드 집합을 검사한다. JS 안전 정수 경계와 누락된 선택 필드도 기존 fixture로 왕복한다. [호환 벡터](../packages/sync-runtime/tests/fixtures/README.md) · [암호 테스트](../crates/sync-runtime/tests/crypto.rs) · [Dexie](../apps/obsidian-plugin/src/adapters/dexie-store.test.ts) · [서로 다른 클라이언트 E2E](../tests/sync-e2e/scenarios/native-cli.test.ts) |

구현 PR에서는 루트에서 다음 명령을 사용한다. Rust 테스트는 단계마다, Wasm 생성과 소비자 검증은 어댑터가 바뀐 단계마다, 두 백엔드 E2E는 통합 직전에 실행한다.

```sh
cargo test --locked -p sync-runtime -p sync-native -p synch-cli
pnpm build:wasm
pnpm lint
pnpm -C packages/sync-runtime typecheck
pnpm -C packages/sync-runtime test --run
pnpm -C apps/obsidian-plugin typecheck
pnpm -C apps/obsidian-plugin test --run
pnpm -C apps/obsidian-plugin build
SYNC_E2E_RUNTIME=node pnpm -C tests/sync-e2e test:e2e
SYNC_E2E_RUNTIME=cloudflare pnpm -C tests/sync-e2e test:e2e
```

스케줄링·배치 크기·직렬화·바이트 복사 또는 예약 수명이 바뀌는 구현 단계에서는 변경 직전 커밋을 기준으로 같은 조건에서 비교한다. `pnpm bench:sync:compare -- --base <변경-직전-커밋> --runtime node --suite quick`으로 지연·처리량을, 대용량 버퍼가 관련되면 `--suite memory`로 파일 하나와 여러 개의 메모리 사용을 본다. 이 벤치마크는 Obsidian 모바일 메모리나 Dexie를 측정하지 않는다. 호스트 고유의 동작은 해당 어댑터 테스트와 구분해 판정한다. [벤치마크 실행·비교 방법](../benchmarks/sync/README.md) · [E2E 범위](../tests/sync-e2e/README.md)

## 구현 결과

| 변경 | 회귀 테스트가 확인하는 동작 |
| --- | --- |
| 스캔 접수·재시도와 rename 복구 순서를 Rust 런타임으로 옮겼다. 네이티브와 Wasm은 파일 목록을 여는 함수를 제공한다. | 스캔 시작 알림에서 볼트를 바꾸면 새 볼트의 목록을 열지 않는다. 같은 저장소를 다시 연결해도 이전 전송 배치는 파일과 커서에 접근할 수 없다. 다른 볼트를 연결하면 예약된 동기화와 이력 조회가 새 소켓을 연다. [스캔 알림](../crates/sync-runtime/src/test_support/sync/roundtrip/live/application.rs) · [전송 접수](../crates/sync-runtime/src/test_support/sync/roundtrip/live/admission.rs) |
| push는 저장소에서 읽은 상태를 조건부 쓰기에 사용하고, 전송할 여섯 필드는 별도 타입으로 만든다. SQLite와 IndexedDB가 같은 수락 결정을 실행한다. | 업로드와 삭제가 섞인 실제 요청에 평문 경로와 해시가 없다. 업로드 뒤 파일을 다시 편집하고 크기 제한에 걸려도 앞선 응답이 도착하면 새 편집과 차단 사유를 보존한다. [혼합 배치와 늦은 수락](../crates/sync-runtime/src/test_support/sync/roundtrip/drain.rs) · [스냅샷 호환성](../crates/sync-runtime/src/store/tests.rs) |
| pull 명령에서 잠글 엔트리·경로와 watcher 억제 범위를 모은다. 쓰기 전 경합은 다시 준비하고, 부분 쓰기와 커밋 후 정리 실패는 다음 복구가 처리한다. | 파일 설치 후 완료 알림이 실패하면 저장 행을 복원한다. 저널 정리만 실패하면 행을 보존한다. 두 경우 모두 다음 pull이 실제 바이트와 저널을 확인한 뒤 커서를 전진시킨다. [Wasm 적용·복구](../packages/sync-runtime/tests/wasm/pull-failure-rollback-apply.test.ts) |
| 미완료 저널을 읽은 작업이 메모리 예약과 잠금을 소유한다. 새 로컬 충돌 사본의 이름에는 편집 시각을 UTC로 넣는다. 재시작 후에는 원본과 후보 파일의 해시를 확인해 사본을 재사용한다. | 사본을 만든 직후 중단해도 반복 동기화에서 같은 사본이 늘어나지 않는다. 재시작 전에 사용자가 사본을 편집하면 그 파일과 원래의 로컬 내용을 모두 남긴다. [재시작 시나리오](../crates/sync-runtime/src/test_support/sync/roundtrip/merge.rs) · [저널 복구](../crates/sync-runtime/src/recovery/host/tests.rs) |
