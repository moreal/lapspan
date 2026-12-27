# 외부 클라우드 에이전트 실행 설계

상태: 구현됨. 2026-12-27에 추천안대로 승인받았다. 기본으로 꺼져 있다. 실제 boat와 OpenRouter로는 아직 실행하지 않았고, [1회 시험 실행](../service/README.md#try-the-real-services-once)은 별도로 승인받는다. 켜고 끄는 방법은 [NixOS 설정](../nix/README.md#external-cloud-agent-for-implementation-tasks)에 있다.

Central에서 만든 구현 작업을 boat.dev의 Pi 같은 외부 클라우드 에이전트가 수행하고, 그 결과를 기존 리뷰와 필수 검사를 거쳐 적용하는 방법을 정한다.

## 요약

- **연결 위치는 project executor가 연결된 로컬 project service다.** 그중 `implementation` 역할의 실행만 외부로 바꾼다. 작업 접수, operator, 리뷰, 필수 검사, 커밋은 그대로 쓴다.
- **Central은 요청, 예산, 상태, 이력을 관리하고, 외부 API 호출과 자격 증명은 executor 호스트에 둔다.**
- **외부 세션은 호출 전에 장부에 기록한다.** 결과를 알 수 없는 호출은 같은 sandbox에 다시 보내지 않는다.
- **외부 결과는 신뢰하지 않는 patch다.** 로컬에서 다시 적용해 tree와 digest를 계산한 뒤 기존 절차에 넣는다.
- **에이전트 사이의 인계는 lapspan이 맡는다.** 이전 patch와 리뷰 의견을 새 실행 환경에 전달하므로 다른 서비스의 에이전트도 이어받을 수 있다.
- boat의 TTL은 실행 중인 prompt를 멈추지 않는다. 그래서 자체 실행 기한과 세션별 모델 키 한도를 함께 쓴다.

[결정할 사항](#결정할-사항)에 추천안을 모았다.

## 근거 표시

- **[코드]** 이 저장소의 `d8cdac1`에서 확인했다.
- **[문서]** 2026-12-25에 공식 문서에서 확인했다. 실제 API는 호출하지 않았다.
- **[미확인]** 문서에서 답을 찾지 못했거나 문서끼리 다르다. 구현이 이 동작에 기대면 안 된다.

boat, Amp, OpenRouter 문서는 요약을 돌려주는 웹 조회 도구로 읽었다. 이 환경에서는 원문을 직접 받을 수 없었다. 필드 이름과 오류 코드는 PR 2에서 [OpenAPI 원문](https://docs.boat.dev/openapi/boat-v1.yaml)과 대조한다. Claude Code 문서는 원문으로 읽었다. routine API 참조 페이지는 요약으로 읽었다.

## 연결 위치

### 비교

| 후보 | 맞는 점 | 문제 | 판단 |
| --- | --- | --- | --- |
| Device와 작업 큐 | lease, 취소, 정리 확인이 있다. | lease가 만료되면 다른 Device가 같은 작업을 받는다. 외부 sandbox는 그동안에도 계속 실행되므로 비용이 드는 중복 실행이 된다. 결과는 256 KiB 이하 JSON이고 저장소에 적용하는 경로가 없다. | 사용하지 않음 |
| Central이 직접 호출 | 관리 지점이 하나다. | Central에는 checkout, 필수 검사, 커밋 서명이 없다. 모든 프로젝트의 외부 자격 증명이 Central에 모이고, 적용 절차를 새로 만들어야 한다. | 사용하지 않음 |
| project executor와 로컬 service | 고정된 기준 커밋, 후보 검증, 독립 리뷰, 필수 검사, 적용과 복구가 이미 있다. 작업이 한 service 인스턴스에 고정된다. | executor 호스트가 꺼지면 감시도 멈춘다. | **추천** |

근거가 되는 코드:

- `service/src/implementation.rs`의 `execute`는 구현 에이전트가 끝나면 `staged_result`로 patch와 tree를 만든다. 그다음 리뷰, 필수 검사, `apply`를 차례로 실행한다. 바꿀 부분은 이 앞의 `agent` 호출 하나다. [코드]
- `pika_implementation_executor_bindings`는 executor를 로컬 DB 하나에 묶는다. 이미 보낸 작업은 다른 인스턴스로 옮겨 가지 않는다. [코드]
- 원격 리뷰에 같은 구조가 있다. `remoteReview.state`가 `pending`인 작업은 `pending_runs`에서 빠지고, 결과가 오면 이어서 실행된다. [코드]

### 기존 구조에서 주의할 점

- **`Backend`에 `boat`를 추가하지 않는다.** `Backend`는 operator, 구현, 리뷰 역할에 모두 적용된다. 리뷰까지 외부로 나가지 않도록 `externalAgent`를 별도 설정으로 둔다.
- **외부 모델은 `externalModel`에 저장한다.** `implementationModel`은 재시작할 때 로컬 operator와 리뷰어의 모델을 고르는 데도 쓰인다. 커밋의 `Assisted-by`에는 실제로 구현한 외부 모델을 적는다.
- **실행 중에 `drain`을 막지 않는다.** `drain`은 작업을 하나씩 처리한다. 외부 세션을 시작한 작업은 대기시키고, 별도 감시 루프가 상태를 확인한다.
- **재시작 처리에서 외부 시도를 제외한다.** `interrupt_abandoned_attempts`는 실행 중인 시도를 모두 중단으로 기록한다. 외부 시도는 장부로 복구한다.

### 역할 분담

```text
Central                       executor 호스트                     외부
작업, 예산 예약, 표시  <---->  project-executor.mjs
                              project service
                                operator (로컬)
                                외부 세션 장부, 감시 루프  <---->  boat sandbox, Pi
                                patch 가져오기, 검증
                                리뷰, 필수 검사, 커밋
```

통신은 지금처럼 executor가 밖으로 연결하는 방향만 쓴다. Central과 executor 호스트에 새 수신 포트를 열지 않는다. boat webhook은 sandbox 상태만 알리고 수신 주소가 필요하므로 쓰지 않는다. [문서]

## 공통 인터페이스

service의 `implementation/external_agent/mod.rs`에 Rust trait `ExternalAgent`로 둔다. 백엔드는 외부 호출 하나씩만 구현한다. 순서, 재시도, 정리는 `domain/src/external_agent.rs`의 상태 전이와 `driver.rs`가 정하므로 서비스마다 다시 만들지 않는다.

호출 실패는 세 가지로 나눈다.

| 분류 | 뜻 | 동작 |
| --- | --- | --- |
| `Rejected` | 실행되지 않았고 다시 보내도 같다. | 시도를 끝내고 정리한다. |
| `NotSent` | 실행되지 않았지만 다시 보낼 수 있다. 연결 실패, 429, 기계 부족이 해당한다. | `Retry-After`를 지켜 다시 보낸다. |
| `Unknown` | 실행 여부를 알 수 없다. | 동작마다 정한 [단계별 복구](#단계별-복구)를 따른다. |

- `Capabilities`는 동작마다 `Support`를 가진다. 여기에 시작 요청의 중복 방지, 이벤트 cursor, 비용 조회 지원 여부를 더한다.
- `Unsupported`와 `Unknown`을 빈 목록이나 성공으로 바꾸지 않는다.
- Central API는 `capabilities`를 그대로 전달한다. 화면은 지원하지 않는 동작의 버튼 대신 이유를 보여 준다.
- **Central의 세션 목록은 항상 지원한다.** 장부에서 읽기 때문이다. 백엔드의 `list`는 잃어버린 세션을 찾는 용도이며 지원 여부가 서비스마다 다르다.
- trait와 boat 구현은 함께 추가한다. Amp와 Claude 어댑터는 실제로 붙일 때 만든다.

### 서비스별 지원 범위

| 동작 | boat의 Pi | Amp Orbs | Claude 클라우드 |
| --- | --- | --- | --- |
| 시작 | Native. sandbox 생성 후 prompt 전송 | Native. `POST /threads`. 개인 토큰이 필요하고 M2M은 쓸 수 없다. | Limited. `claude --cloud "작업"`은 있으나 이 형태의 기계 판독 출력은 문서에 없다. routine `/fire`는 세션 ID를 돌려주지만 research preview다. |
| 시작 중복 방지 | 생성은 `Idempotency-Key`로 24시간. prompt는 문서에 없음 | 문서에 없음 | `/fire`는 없다고 명시. `--cloud`는 문서에 없음 |
| 목록 | Native. label 필터 | Native. thread 목록 | Unsupported. 스크립트용 방법을 찾지 못했다. |
| 상태 | Native. prompt 실행 상태 | Native. `agentState` | Unsupported. 문서에서 찾지 못했다. |
| 이벤트 | Native. cursor로 polling | Native. SSE와 cursor | Unsupported. 문서에서 찾지 못했다. |
| 후속 지시 | Native. 실행 중 `steer` | Native. `messageID`로 중복 방지, `steer` 선택 | Native. `claude -p "메시지" --cloud <id> --output-format json` |
| 중지 | Native. `interrupt`, `stop` | Native. `interrupt` | Unsupported. 웹에서만 확인했다. |
| 삭제 | Native. `DELETE` | Limited. M2M 전용이라 시작에 쓴 개인 토큰으로는 할 수 없다. | Limited. 웹에서만 가능하다. |
| 결과 | 파일 API로 patch 다운로드 | Git 또는 `amp sync` | GitHub 브랜치 |

추가로 확인한 내용:

- `claude agents --json`은 로컬 background 세션을 출력한다. 클라우드 세션 목록이 아니다. `--teleport`의 목록은 대화형 선택 화면이다. [문서]
- self-hosted 환경은 `claude -p ... --environment <id> --output-format json`으로 세션 ID를 받을 수 있고 Stop hook으로 응답을 읽을 수 있다. Anthropic이 관리하는 환경과는 다른 후보로 다룬다. [문서]
- Claude 클라우드는 상태 조회와 중지가 없으므로 자동 실행 백엔드의 최소 조건을 충족하지 못한다. 최소 조건은 `start`, `status`, `stop`, `collect`다.

출처: [boat API](https://docs.boat.dev/api/v1.md), [boat 통합 에이전트](https://docs.boat.dev/integrated-agents.md), [Amp API](https://ampcode.com/api/external), [Claude Code 클라우드](https://code.claude.com/docs/en/claude-code-on-the-web), [routine 실행 API](https://platform.claude.com/docs/en/api/claude-code/routines-fire), [self-hosted 환경 테스트](https://code.claude.com/docs/en/self-hosted-environments-testing)

## boat에서 확인한 동작

| 항목 | 확인한 내용 | 설계에 미치는 영향 |
| --- | --- | --- |
| 생성 | `Idempotency-Key`는 24시간 유지된다. 같은 키에 다른 본문은 `409 idempotency_key_reused`다. | 요청 본문도 재시도 때 같아야 한다. |
| prompt | `202`와 `promptId`, `conversationId`를 돌려준다. 중복 방지 키는 문서에 없다. | 응답을 못 받으면 다시 보내지 않는다. |
| 실행 상태 | `sending`, `queued`, `running`, `finished`, `failed`, `interrupted` | sandbox의 `idle` 대신 prompt 상태로 완료를 판단한다. |
| 이벤트 | `sort=asc`와 cursor로 읽는다. 일부 이벤트는 `is_streaming`인 중간 상태다. | 실행이 끝난 뒤 완료된 응답만 읽어 표시용으로 저장한다. |
| `steer` | Pi는 실행 중인 turn에 전달한다. 실행 중이 아니면 `409 no_running_turn`이다. `late`면 새 turn으로 실행된다. | `late`면 sandbox가 다시 `idle`이 될 때까지 결과를 가져오지 않는다. |
| TTL | 기본 1시간이다. **prompt가 실행 중이거나 대기 중이면 TTL만큼 계속 연장된다.** | TTL은 실행 시간 한도가 아니다. |
| 정지 | 디스크를 저장한 뒤 정지한다. 저장에 실패하면 계속 실행된다. | 접수 응답이 아니라 완료 상태를 확인한다. |
| 보관 | 정지한 sandbox의 디스크는 14일 뒤 삭제 대상이 된다. | 결과를 가져오면 명시적으로 삭제한다. |
| 삭제 | `X-Ascii-Confirm-Delete` header가 필요하다. `202` 뒤에 삭제 작업을 polling한다. | `completed`까지 확인한다. |
| `noEnv` | 계정의 환경 변수, GitHub, agent 로그인을 넣지 않는다. 요청의 `env`는 들어간다. | 항상 `true`로 둔다. |
| 네트워크 | 생성할 때 `allow` 목록을 지정할 수 있다. `network.write` 권한이 필요하다. | 기본 차단으로 시작한다. |

출처: [생성](https://docs.boat.dev/api/reference/sandboxes/create-sandbox.md), [prompt](https://docs.boat.dev/api/reference/agent/prompt-sandbox-agent.md), [prompt 상태](https://docs.boat.dev/api/reference/agent/get-prompt-run-status.md), [이벤트](https://docs.boat.dev/api/reference/agent/list-sandbox-events.md), [steer](https://docs.boat.dev/api/reference/agent/steer-a-running-turn.md), [자동 정지](https://docs.boat.dev/long-running-tasks/auto-stop.md), [정지](https://docs.boat.dev/api/reference/sandboxes/stop-and-archive-sandbox.md), [삭제](https://docs.boat.dev/api/reference/sandboxes/permanently-delete-sandbox-data.md), [환경 접근](https://docs.boat.dev/environments/access.md), [네트워크](https://docs.boat.dev/network-policy/outbound.md)

### 실제 호출 전에 확인할 수 없는 것

1. `network.mode=allow`에서 통합 Pi prompt가 동작하는지
2. `noEnv`와 `env.OPENROUTER_API_KEY` 조합으로 Pi가 원하는 모델을 쓰는지
3. 이벤트의 `id`와 `promptId`의 관계, 마지막 페이지 뒤에 cursor를 이어 쓰는 방법
4. 생성 직후 label 목록에 sandbox가 바로 보이는지
5. 실행 중인 sandbox를 바로 삭제할 수 있는지
6. 이벤트 조회에 필요한 API 키 권한
7. 업로드 URL의 호스트와 크기 한도
8. 명령 기록 보관 기간. 문서에 24시간과 90일이 함께 있다.
9. `/events/stream`. 한 문서에는 있고 다른 문서는 SSE가 없다고 한다. 사용하지 않는다.

승인받은 1회 시험 실행에서 확인한다. `service/trial-external-agent.mjs`는 1~7번을 확인한다. 8번은 문서에 남기고 9번은 사용하지 않으므로 확인하지 않는다. 1번이나 2번이 실패하면 네트워크를 자동으로 열지 않고 멈춘 뒤 다시 결정한다.

## 실행 흐름

1. Central이 `externalAgent: "boat"`가 있는 작업을 받는다. executor가 이 기능을 지원한다고 알린 경우에만 배정한다. 기존 `skills`, `sandbox`, `followUp`과 같은 호환성 방식이다.
2. 로컬 operator가 지금처럼 질문하거나 구현을 위임한다.
3. service가 코드 반출 정책을 검사하고 Central에 세션 비용 상한을 예약한다. 예산이 부족하면 기존 `budgetHold`로 기다린다. 기다린 세션은 시도 횟수에 넣지 않는다.
4. 장부에 시도를 기록하고, 제한된 모델 키와 sandbox를 만든 뒤 코드를 올리고 prompt를 보낸다.
5. 작업을 `delegated` 단계의 외부 대기 상태로 둔다. 감시 루프가 상태와 이벤트를 읽는다.
6. prompt가 끝나면 patch를 가져온다. 새 로컬 checkout에서 검증하고 기존 후보로 저장한다.
7. 모델 키를 폐기하고 sandbox를 삭제한다.
8. 기존 리뷰, 필수 검사, 적용을 실행한다.

작업의 공개 `phase`와 `state`는 늘리지 않는다. 세부 상태는 `externalSession`으로 보여 준다. Central 실행 슬롯은 외부 실행과 정리가 끝날 때까지 유지한다. 단순하고, 외부 세션 수도 기존 한도 안에 들어온다.

## 세션 장부와 복구

### 저장 위치

로컬 SQLite의 `external_sessions`가 원본이다.

| 내용 | 용도 |
| --- | --- |
| 세션 ID, 작업, 시도 번호, 정리 여부 | 외부 호출 전에 만드는 임의 ID와 작업 연결 |
| 실행 계획 | 시작할 때의 백엔드, 모델, 네트워크, 기한, 비용 한도. 설정이 바뀌어도 이 값을 쓴다. |
| 상태 | 도메인의 `Session`. 현재 단계와 외부에 남아 있는 자원 |
| 외부 ID | 모델 키 hash, sandbox, 대화, prompt, 삭제 작업 |
| 시각과 재시도 | 단계 시작, 실행 기한, 다음 호출 시각, 마지막 오류 코드 |
| 비용 | 모델과 sandbox의 확인된 비용 |

작업 하나에 끝나지 않은 외부 세션은 하나만 허용한다. SQLite 부분 unique index로 강제한다. 작업이 실패하거나 취소되어도 장부 행은 정리가 끝날 때까지 남는다.

Central은 `pika_external_sessions`에 표시와 예산에 필요한 값만 저장한다. 감시 루프가 상태를 바꿀 때마다 service가 Central에 직접 보고한다. 작업이 끝난 뒤의 정리와 정산도 이 경로로 전달되고, Central이 응답하지 않으면 다시 보낸다. 보고 형식은 `domain/src/external_agent.rs`의 `SessionReport`를 service와 Central이 함께 쓴다. 외부 ID, 상태, 시각, 비용, 지원 범위가 대상이다. 로컬 DB를 잃어버렸을 때 운영자가 외부 세션을 찾을 수 있게 한다. prompt, 이벤트 본문, 도구 입력과 출력, 서명된 URL은 보내지 않는다.

### 단계별 복구

`step`은 호출 전에 `~ing`으로, 응답을 저장한 뒤 다음 단계로 바꾼다.

| 중단된 시점 | 재시작 후 동작 |
| --- | --- |
| 모델 키 생성 중 | 키 이름에 넣은 세션 ID로 찾아 폐기하고 새 키를 만든다. |
| sandbox 생성 중 | 24시간 안이면 같은 키와 같은 본문으로 재시도한다. 이후에는 label로 찾는다. 찾지 못하면 이 시도를 포기한다. |
| 코드 업로드 중 | 같은 파일을 다시 올리고 SHA-256을 확인한다. |
| **prompt 전송 중** | **다시 보내지 않는다.** 모델 키를 폐기하고 sandbox를 정리한 뒤 새 시도를 만든다. |
| 실행 중 | 저장한 `prompt_id`로 상태 조회를 이어 간다. |
| 결과 가져오는 중 | 다시 다운로드하고 digest를 비교한다. 정지된 경우에는 재개해서 읽는다. |
| 정리 중 | 폐기, 중단, 삭제를 완료할 때까지 반복한다. |

상태 전이는 `domain/src/external_agent.rs`에 있다. `domain/tests/external_agent.rs`가 응답 유실, 재시작, 취소의 모든 순서를 탐색한다.

- 재시도할 생성 요청에는 모델 키가 들어 있다. 이 값은 장부에 넣지 않고 service의 비공개 상태 디렉터리에 `0600` 파일로 둔다. 가져온 patch에 키가 섞였는지도 이 값으로 검사하고, 세션 정리가 끝나면 지운다.
- 새 시도는 이전 키의 폐기와 이전 sandbox의 정리를 확인한 뒤 시작한다. 자동 재시도는 한 번이고 비용 상한도 새로 예약한다. 따라서 제안한 한도에서 작업 하나의 외부 비용 예약은 최대 $12다. 다시 실패하면 작업을 실패로 끝낸다.
- 외부 호출은 장부에 기록한 뒤에만 하므로 장부에 없는 sandbox는 생기지 않는다. 생성 응답을 못 받은 sandbox는 세션 ID label로 찾는다. 전체 목록을 주기적으로 대조하지는 않는다.
- 실행을 뺀 단계 하나가 30분 넘게 진행되지 않으면 시도를 끝내고 정리한다.
- label에는 임의의 인스턴스 ID와 세션 ID만 넣는다. boat는 label을 잠긴 데이터로 취급하지 않으므로 프로젝트나 이슈 이름을 넣지 않는다. [문서]

이 방식은 외부 호출의 정확히 한 번 실행을 보장하지 않는다. 대신 다음을 보장한다.

- 결과를 알 수 없는 prompt를 같은 세션에 두 번 보내지 않는다.
- 장부가 지정한 시도 하나의 결과만 후보가 된다.
- 버려진 시도의 모델 비용은 그 시도의 키 한도로 제한된다.

### 후속 지시

- Central에 `POST /v1/tasks/{id}/follow-up`을 추가한다. 본문은 `requestId`와 최대 4 KiB의 `message`다. 기존 작업별 `action`에 `follow_up` 종류를 더한다.
- 처리되지 않은 `action`이 있으면 409를 돌려준다. 전달하기 전에 세션이 끝나면 `not_delivered`로 표시한다. 취소는 대기 중인 후속 지시보다 우선한다.
- 실행 중인 세션에만 보낸다. 끝난 작업에는 기존 **Start follow-up**을 쓴다.
- `steer`도 중복 방지 키가 문서에 없다. 응답을 못 받으면 `전달 여부 확인 불가`로 표시하고 자동으로 다시 보내지 않는다.
- 사람이 답하면 시도 횟수를 다시 센다. 자동으로 이어지는 시도는 답변마다 최대 두 번이다.
- 에이전트가 질문하면 세션을 먼저 정리한 뒤 기존 `waiting` 상태로 바꾼다. `waiting`이 되면 Central 실행 슬롯이 풀리기 때문이다. 답변 후에는 지금처럼 기준 커밋에서 새로 시작한다. 이전 외부 작업 내용은 이어지지 않는다.

### 취소와 정리

1. Central이 기존 방식으로 취소를 기록한다. 로컬 service는 장부의 목표를 `cancel`로 바꾼다.
2. 모델 키를 비활성화한다. boat가 응답하지 않아도 추가 모델 비용을 막기 위해 먼저 한다. sandbox를 삭제한 뒤 사용량을 정산하고 키를 삭제한다. 이 문서의 키 폐기는 이 두 단계를 뜻한다.
3. 해당 conversation을 `interrupt`하고 prompt가 끝났는지 확인한다.
4. sandbox를 삭제하고 삭제 작업이 `completed`인지 확인한다. 실행 중 삭제가 거부되면 `stop` 완료 후 다시 삭제한다.
5. 그전까지 `cleanupPending=true`를 유지한다. Central은 정리가 확인된 뒤에 취소를 확정한다.

정리가 15분 넘게 끝나지 않으면 작업에 이유와 sandbox ID를 표시하고 재시도를 계속한다. 성공과 실패 경로도 같은 정리 절차를 쓴다. 취소와 완료가 동시에 일어나면 먼저 저장된 로컬 상태가 이긴다. 취소 뒤에 도착한 결과는 버린다.

## 자격 증명

| 값 | 위치 | 권한 |
| --- | --- | --- |
| boat API 키 | executor 호스트의 비공개 runtime 파일 | 생성, 조회, prompt, 명령, 파일, 정지, 재개, 자신이 만든 sandbox 삭제, `network.write` |
| 모델 키 관리용 키 | executor 호스트의 비공개 runtime 파일 | 세션별 키 생성, 조회, 폐기 |
| 세션별 모델 키 | 해당 sandbox의 `env` | 모델 호출. 세션 한도 적용 |
| GitHub, Central, executor, 기존 모델 토큰 | sandbox에 넣지 않음 | 해당 없음 |

- NixOS에서는 기존 토큰처럼 systemd `LoadCredential`을 쓴다. 그 밖에는 절대 경로를 가리키는 환경 변수를 쓴다.
- boat 키는 `admin` 대신 필요한 action만 지정해 만든다. 기본 만료는 문서에 30일과 90일이 함께 있으므로 만료일을 직접 지정한다.
- **sandbox 안의 에이전트는 세션별 모델 키를 읽을 수 있다.** 완전히 숨기려면 boat의 AI credentials proxy가 필요하다. 문서상 $500 이상의 플랜이 필요하며, 2026년 12월 플랜 변경 전 계정은 예외다. 추천안은 키를 짧게 쓰고, 한도를 걸고, 폐기하는 방식이다.
- 외부 API 오류 본문과 요청 본문은 로그에 남기지 않는다. 상태 코드, 오류 코드, `requestId`만 남긴다. 가져온 patch에 이번 세션의 키가 들어 있으면 결과를 거부한다.
- HTTPS만 허용하고 redirect를 따르지 않는다. boat 주소는 고정한다. 테스트용 주소는 loopback만 허용한다.

출처: [API 키 권한](https://docs.boat.dev/api-keys/scopes.md), [AI credentials](https://docs.boat.dev/ai-credentials.md), [OpenRouter 관리 키](https://openrouter.ai/docs/guides/overview/auth/management-api-keys)

나중에 Claude 클라우드를 연결할 때는 executor 호스트에서 `claude auth login`을 한다. 이 로그인은 최대 30일이며, API 키나 `claude setup-token`으로는 클라우드 세션을 만들 수 없다. 출처: [Claude 자동화 인증](https://code.claude.com/docs/en/self-hosted-environments-testing#authenticate-from-ci)

## 비용 한도

boat에는 자동 AI 비용 한도가 없고, 개인 계정에는 금액 상한도 없다. [문서] 한 가지 장치에 의존하지 않고 네 단계로 제한한다.

| 단계 | 제안값 | 막는 것 |
| --- | --- | --- |
| 동시 외부 세션 | 프로젝트당 1개 | 여러 세션의 동시 지출 |
| 실행 기한 | prompt 시작 후 60분 | 끝나지 않는 실행. service가 `interrupt`와 삭제를 수행 |
| 세션별 모델 키 한도 | $5 | service가 꺼진 동안의 모델 비용 |
| Central 예산 예약 | $6 | 프로젝트 예산 초과. 모델 $5와 sandbox $1 |

- 새 표에 예약액을 저장하고 `pika_project_model_budget` view에 합산한다. `pika_research_spend`와 같은 방식이다. 기존 예산 확인 쿼리는 모두 이 view를 읽는다. [코드]
- 끝나면 OpenRouter의 키별 `usage`와 boat의 `/usage`로 정산한다. boat의 비용은 세션 ID label로 묶어 조회하므로 삭제한 sandbox도 포함된다. 비용을 확인하지 못하면 예약을 유지한다. 기존 모델 요청과 같은 규칙이다.
- boat의 `default` 크기는 4 vCPU, 8 GB이며 정가가 시간당 $0.036이다. $1은 약 27시간에 해당한다. `/usage`의 금액은 플랜에 포함된 시간을 빼지 않은 정가다. [문서]
- sandbox TTL은 60분으로 둔다. prompt가 끝난 뒤 service가 정리하지 못한 sandbox를 멈추는 용도다.
- 로컬 operator와 리뷰 비용은 지금처럼 모델 gateway에서 따로 예약한다.

**남는 위험:** executor 호스트가 오래 꺼지고 prompt가 끝나지 않으면 sandbox는 계속 실행될 수 있다. 모델 비용은 키 한도에서 멈추지만 기계 비용은 하루 약 $0.87씩 늘어난다. OpenRouter가 한도를 약간 넘길 수 있는지와 사용량 반영 지연은 문서에서 확인하지 못했다. boat 자동 충전은 꺼 두는 것을 권한다.

출처: [boat 가격](https://docs.boat.dev/pricing.md), [boat 결제](https://docs.boat.dev/billing.md), [OpenRouter 키 한도](https://openrouter.ai/docs/guides/best-practices/capping-shared-agent-keys)

## 외부로 나가는 범위

| 보내는 것 | 받는 곳 |
| --- | --- |
| 기준 커밋의 추적 파일 전체 | boat. 에이전트가 읽은 부분은 OpenRouter와 모델 제공자에도 전달 |
| 작업 결과, 제약, 완료 조건, 이슈 설명 | boat, OpenRouter, 모델 제공자 |
| operator의 지시, 질문과 답변, 첨부한 입력 파일, 이전 작업 맥락 | boat, OpenRouter, 모델 제공자 |
| 임의의 세션 ID | boat, OpenRouter |

보내지 않는 것: Git 이력과 작성자, remote 주소, 추적하지 않는 파일, 커밋하지 않은 변경, 호스트 환경 변수, 서명 키, GitHub 권한.

- **프로젝트별로 켠다.** 기본값은 꺼짐이다. 작업별 선택은 허용된 프로젝트에서만 가능하다.
- `denyPaths`에 해당하는 추적 파일이 있으면 그 파일만 빼지 않고 시작을 거부한다. 일부를 빼면 기준 tree가 달라져 결과를 정확히 검증할 수 없다.
- Git submodule과 LFS가 있는 기준 커밋은 첫 버전에서 거부한다. 묶음 크기 한도는 32 MiB다.
- 외부 네트워크는 `openrouter.ai`만 허용하고 `inbound`는 `boat-only`로 둔다. 이 상태에서는 새 의존성을 내려받지 못한다. 필요한 registry는 운영자가 프로젝트별로 추가한다. 필수 검사는 어느 경우에도 로컬에서 실행한다.
- 네트워크 제한도 유출을 완전히 막지는 못한다. 허용한 모델 서비스로는 코드가 나간다.
- 작업 화면에 외부 백엔드, 모델, 기준 커밋, 허용된 네트워크를 표시한다.
- 삭제를 요청해도 boat는 결제, 사용량, 보안 감사 기록을 유지한다. 내용이 없는 기록이라고 설명한다. OpenRouter와 모델 제공자의 보관 정책은 선택한 모델에 따라 다르므로 활성화 전에 확인한다.

출처: [boat 데이터 보관](https://docs.boat.dev/data-retention.md)

### 코드 전달 방법

기준 커밋의 tree로 부모 없는 임시 커밋을 만들고, 그 커밋만 Git bundle로 올린다. tree 해시는 그대로이고 이력은 포함되지 않는다. 임시 ref는 비공개 checkout에 만들며 대상 저장소는 바꾸지 않는다.

이 저장소로 시험한 결과:

- bundle 크기는 1.6 MB였고 복제본의 커밋은 하나였다.
- 복제본의 기준 tree가 원본 `HEAD^{tree}`와 같았다.
- 중간 커밋, 파일 삭제, binary 파일이 있는 변경을 patch로 만들어 원본 checkout에 적용했다. 결과 tree가 같았다.

## 결과를 리뷰와 필수 검사로 가져오기

1. prompt가 `finished`이고 sandbox에 실행 중인 작업이 없는지 확인한다.
2. 고정된 명령으로 임시 기준 커밋과 작업 디렉터리의 차이를 binary patch로 만든다. 에이전트가 sandbox 안에서 커밋했어도 차이를 모두 포함한다.
3. patch와 `result.json`을 파일 API로 받는다. `result.json`은 기존 `status`, `summary`, `question`, `reason` 형식을 따른다. 크기, 형식, UTF-8을 확인한다. 파일이 없거나 잘못되면 실패로 처리한다.
4. 새 로컬 checkout을 원래 기준 커밋으로 만들고 `git apply --index`로 적용한다. sandbox의 `.git`, 설정, hook은 가져오지 않는다.
5. 기존 `staged_result`가 patch와 tree를 다시 계산한다. 빈 patch와 512 KiB를 넘는 patch는 거부한다.
6. `resultDiff`, `patchSha256`, `resultTree`를 저장한다. 여기부터 로컬에서 만든 후보와 같은 경로다.

이후 규칙은 바뀌지 않는다.

- 독립 리뷰가 같은 patch digest를 모두 승인해야 한다. 원격 리뷰 workflow도 그대로 쓸 수 있다.
- 필수 검사는 정확히 그 tree에서 로컬로 실행한다. 외부 에이전트가 보고한 검사 결과는 참고 자료일 뿐 통과 근거가 아니다.
- 기준 브랜치가 움직였거나 작업 디렉터리가 깨끗하지 않으면 적용하지 않는다.
- 외부 요약과 patch는 리뷰어에게 신뢰하지 않는 자료로 전달한다.
- 외부 서비스에 push나 PR 생성 권한을 주지 않는다.

### 서비스별 산출물 회수

| 서비스 | 코드 변경 | 그 밖의 파일과 기록 |
| --- | --- | --- |
| boat의 Pi | sandbox에서 만든 patch를 파일 API로 받는다. | 첫 버전은 파일 API로 받는다. `/artifacts`로는 파일당 50 MiB까지 받을 수 있다. 대화와 도구 사용은 `/events`로 읽는다. |
| Amp Orbs | `amp sync --apply <thread>` 또는 push한 Git 브랜치. push하지 않은 변경도 `amp sync`로 받을 수 있다. | 메시지와 이벤트 API가 있다. 임의의 파일을 내려받는 API는 확인하지 못했다. |
| Claude 클라우드 | push한 GitHub 브랜치 | 스크립트로 파일이나 로그를 받는 방법은 확인하지 못했다. VM이 회수되면 push하지 않은 변경은 사라진다. |

- 첫 버전에서 후보가 되는 것은 patch뿐이다.
- 로그, 스크린샷, 보고서는 에이전트가 `/home/user/lapspan/artifacts/`에 두고 `result.json`에 이름과 SHA-256을 적는다. 최대 8개, 파일당 5 MiB, 합계 10 MiB만 받아 executor 호스트에 신뢰하지 않는 자료로 저장한다. Central에는 이름, 크기, digest만 보낸다.
- 목록에 없는 파일, 경로 이탈, symlink, digest 불일치, 세션 키가 든 파일은 거부한다. 산출물이 거부되어도 patch 검증과는 별도로 표시한다.
- 산출물을 저장한 뒤에 sandbox를 삭제한다.

출처: [boat 산출물](https://docs.boat.dev/api/reference/agent/download-sandbox-artifact.md), [Amp Orbs](https://ampcode.com/docs/orbs)

Amp와 Claude 클라우드의 결과가 Git 브랜치로 오더라도 `collect`에서 같은 형식의 patch로 바꾼다.

## 에이전트 사이의 협업

클라우드 에이전트끼리 직접 연결하지 않는다. lapspan이 결과를 받아 다음 에이전트에게 전달한다. 서비스마다 다른 세션 공유 기능에 기대지 않고, 서로 다른 서비스 사이에서도 같은 방식으로 이어받을 수 있다.

### 인계 묶음

다음 시도에 전달하는 내용은 네 가지다.

1. 원래 요청과 기준 커밋
2. 마지막 후보 patch와 digest
3. 이전 에이전트의 요약
4. 리뷰 의견과 실패한 필수 검사의 결과

새 sandbox에서 기준 커밋을 풀고 이전 patch를 적용한 뒤 작업을 시작한다. 결과 patch는 항상 원래 기준 커밋과 비교해 만든다. 따라서 마지막 에이전트의 결과에 앞선 변경도 모두 포함된다. 요약, 리뷰 의견, 검사 출력은 신뢰하지 않는 참고 자료로 표시하고 크기를 제한한다.

### 리뷰 의견을 돌려보내기

지금은 리뷰가 변경을 요청하면 적용을 보류할 뿐 구현 에이전트에게 돌려보내지 않는다. **Start follow-up**은 이전 결과의 설명과 커밋 SHA를 넘기지만 적용되지 않은 patch는 넘기지 않는다. [코드] 다음 절차를 추가한다.

1. 리뷰가 변경을 요청하거나 필수 검사가 실패하면 인계 묶음을 장부에 저장한다.
2. 이전 sandbox와 모델 키를 정리하고 새 시도를 시작한다.
3. 새 patch는 digest가 다르므로 독립 리뷰와 필수 검사를 처음부터 다시 거친다. 이전 승인은 쓰지 않는다.
4. 다시 거부되면 작업을 끝내고 마지막 patch와 의견을 보여 준다. 수정하는 세션이 후보를 만들지 못하고 끝나면 이전 후보와 의견을 되돌려 보여 준다.

원격 리뷰 workflow를 쓰는 작업은 자동 수정을 하지 않는다. 원격 리뷰 결과가 작업 하나에 patch 하나로 묶여 있기 때문이다. 리뷰가 거부되면 지금처럼 끝난다.

자동 수정은 한 번이다. 실패 복구용 재시도와 횟수를 나눠 쓰므로 외부 시도는 작업당 최대 두 번이고, 비용 예약의 최댓값도 $12로 유지된다.

같은 sandbox에서 대화를 이어 가면 이전 맥락이 남고 준비 시간이 줄어든다. 대신 리뷰가 끝날 때까지 sandbox와 모델 키를 유지해야 하고, 다른 서비스로 넘길 때는 쓸 수 없다. 첫 버전은 새 sandbox만 쓴다.

### 서비스별로 가능한 협업

| 단계 | boat의 Pi | Amp Orbs | Claude 클라우드 |
| --- | --- | --- | --- |
| 작업 전달 | 파일 업로드와 prompt. GitHub 없이 가능하다. | 프로젝트를 지정해 thread를 만든다. API에서 시작 브랜치를 지정하는 방법은 확인하지 못했다. | 현재 GitHub 브랜치를 복제한다. 로컬 저장소를 bundle로 올릴 수도 있다. |
| 실행 중 지시 | `steer` | 메시지에 `steer: true` | `claude -p "메시지" --cloud <id>`가 메시지를 대기열에 넣는다. |
| 끝난 뒤 이어서 지시 | 같은 `conversationId`로 prompt를 보낸다. 정지한 sandbox를 재개해도 대화와 파일이 남는다. | 새 메시지를 보내면 orb가 대화와 파일을 유지한 채 다시 시작된다. | 실행 중인 세션은 가능하다. 완료되거나 VM이 회수된 세션에서의 동작은 확인하지 못했다. |
| 같은 서비스의 다른 에이전트가 이어받기 | 같은 sandbox에서 Pi를 다른 에이전트로 바꾸면 이전 대화가 전달된다. fork는 디스크를 복사한다. 실행 중인 sandbox의 fork에는 최근 변경이 빠질 수 있다. | 에이전트가 다른 thread를 시작하고 메시지를 주고받을 수 있다. 메시지만으로 파일과 커밋이 옮겨지지는 않는다. | push한 브랜치에서 새 세션을 시작한다. CLI의 `--fork-session`은 클라우드 세션을 지원하지 않는다. |
| 다른 서비스가 이어받기 | lapspan의 인계 묶음 | lapspan의 인계 묶음. orb에 patch를 넣는 API는 확인하지 못했다. | lapspan의 인계 묶음을 적용한 브랜치나 bundle |

출처: [boat 대화](https://docs.boat.dev/integrated-agents/conversations.md), [boat 재개와 fork](https://docs.boat.dev/snapshots/resume-and-fork.md), [Amp 에이전트 간 협업](https://ampcode.com/docs/orbs/agent-to-agent), [Amp API](https://ampcode.com/api/external), [Claude Code 클라우드](https://code.claude.com/docs/en/claude-code-on-the-web)

## 화면 변경

화면의 자리와 상태 이름은 [정보 구조 제안](../web/ia/INFORMATION-ARCHITECTURE.md)을 따른다. Central 프론트엔드에서 다섯 곳이 바뀐다. 변경 전후 화면은 PR 7 본문에 있다. 화면 문구는 기존 UI처럼 영어다.

| 화면 | 바뀌는 점 |
| --- | --- |
| 새 구현 요청 | 실행할 서비스, 밖으로 나가는 코드, 시도당 예약 금액을 제출 전에 보여 준다. 프로젝트에서 외부 실행을 켰으면 외부 실행이 기본이고, 작업마다 **Run with**에서 실행기의 에이전트로 바꿀 수 있다. |
| 구현 작업 | 외부에서 실행 중이면 **Active execution sessions** 자리에 **Cloud session**을 둔다. 상태, 시도 횟수, 시간 한도, 비용, 기준 커밋을 보여 주고 후속 지시를 받는다. 취소는 기존 **Cancel implementation**을 쓴다. |
| 리뷰가 변경을 요청한 작업 | **Review timeline**에 거부된 후보와 의견, 진행 중인 수정을 보여 준다. 필수 검사가 실패해서 수정하면 검사 이름을 보여 준다. |
| 프로젝트의 **Runtime** | **Cloud sessions** 표를 추가한다. 실행 중이거나 정리하지 못한 세션을 한곳에서 찾고 해당 작업으로 이동한다. |
| 받은함 | 정리가 15분 넘게 끝나지 않은 세션을 **Cleanup incomplete**로 올린다. |

- 서비스가 후속 지시를 지원하지 않으면 입력란 대신 이유를 보여 준다. 정리에 실패하면 **Cleanup incomplete**와 다음 재시도 시각을 표시한다.
- 세션 상태를 별도의 실행 세션 화면에만 두는 안과 비교했다. 작업 화면에 두면 상태를 보기까지 화면 이동이 한 번 줄어든다. 대신 대화가 아래로 밀리므로 코드 전송 범위와 이전 세션은 접어 둔다.
- 전역 메뉴는 늘리지 않는다. 프로젝트 화면에 표를 추가한 후보 모델에서 사라지는 경로는 없었다.

## 테스트

### 가짜 boat 서버

`service/fixtures/fake-boat.mjs`에 Node 표준 라이브러리로 만든다. 임의의 loopback 포트에서 실행하고 실제 임시 Git 저장소로 patch를 만든다. 모델 키 API도 같은 프로세스에서 흉내 낸다.

- 문서에 있는 동작만 구현한다. 응답 형식은 2026-12-27에 공개 API 문서와 대조했다. OpenAPI 원본 파일과 직접 비교하지는 않았다.
- 알 수 없는 필드, 빠진 header, 잘못된 상태 전이는 실제 문서처럼 거부한다.
- [미확인] 동작은 여러 경우를 켤 수 있게 한다. 예를 들어 생성 직후 label 목록에 보이는 경우와 보이지 않는 경우를 모두 시험한다.
- 요청 처리 전, 처리 후 응답 전, 응답 도중에 연결을 끊을 수 있게 한다.
- 받은 호출을 비밀 값 없이 기록해 테스트가 호출 횟수를 확인한다.

### 필수 시나리오

`service/verify-external-agent.mjs`는 실제 service 프로세스와 가짜 서버를 실행한다.

| 시나리오 | 확인할 결과 |
| --- | --- |
| 정상 완료 | 리뷰와 필수 검사 후 커밋 하나, sandbox와 키 정리 |
| 생성 응답 유실 | sandbox 하나 |
| prompt 응답 유실 | 같은 sandbox에 두 번째 prompt 없음, 이전 시도 정리 후 새 시도 |
| 각 단계에서 `SIGKILL` | 재시작 후 이어서 완료하거나 정리, 후보 하나 |
| 실행 중 취소, 취소와 완료 경합 | 커밋 없음, 정리 완료 전에는 `cleanupPending` |
| `stop` 저장 실패, 삭제 지연 | 정리 완료로 잘못 표시하지 않음 |
| 401, 402, 409, 429, 503 | `Retry-After` 준수, 재시도 불가 오류에서 멈춤 |
| 후속 지시의 `native`, `late`, 응답 유실 | 상태를 구분하고 중복 전송 없음 |
| 리뷰가 변경을 요청한 뒤 수정 성공 | 이전 patch와 의견 전달, 새 digest로 모든 리뷰와 검사 재실행, 커밋 하나 |
| 수정한 결과도 거부됨 | 세 번째 외부 시도 없음, 마지막 patch와 의견 보존 |
| 실행 기한 초과 | 키 폐기, 중단, 삭제 |
| 잘못된 patch, 너무 큰 patch, 경로 이탈, 키 포함 | 후보로 저장하지 않음 |
| 산출물의 경로 이탈, symlink, 크기 초과, digest 불일치 | 해당 산출물을 저장하지 않고 이유를 표시 |
| 리뷰 거부, 필수 검사 실패, 기준 변경 | 기존과 같이 적용하지 않음 |
| 오래된 executor | 작업을 배정하지 않고 업그레이드 필요로 표시 |
| 비밀 값 표식 | DB, 로그, Central 요청, 이벤트에 없음 |

Central은 폐기 가능한 PostgreSQL에서 예산 동시 예약, 재전송된 정산, 인증 범위, migration을 시험한다. 상태 전이는 `domain`의 순수 함수로 두고 가능한 순서를 작은 범위에서 모두 확인한다.

가짜 서버가 통과해도 실제 boat에서 동작한다는 뜻은 아니다. 실제 확인은 승인 후 합성 저장소로 한 번 실행하며 자동 테스트에 넣지 않는다.

## 구현 순서

2번부터 4번까지는 PR 하나로 합쳤다. 장부와 결과 가져오기가 없으면 클라이언트를 호출하는 코드가 없어 따로 시험할 수 없기 때문이다. 나머지는 각 항목이 draft PR 하나다. 외부 실행은 기본으로 꺼져 있다.

| PR | 내용 | 완료 기준 |
| --- | --- | --- |
| 1 | `domain`: 지원 범위, 세션 상태 전이, 복구 판단 | 중복 prompt와 정리 전 완료가 불가능함을 상태 탐색 테스트로 확인 |
| 2 | service: trait, boat 클라이언트, 세션별 모델 키, 가짜 서버 | API 문서 대조, 오류 분류, 비밀 값 비노출 테스트 |
| 3 | service: 장부, 감시 루프, 재시작 복구, 취소와 정리 | 단계별 강제 종료 테스트 |
| 4 | service: 코드 묶음, 결과 가져오기, 구현 역할 연결, 인계 묶음과 자동 수정 | 가짜 서버로 리뷰 거부, 수정, 커밋까지 완료. loopback 주소에서만 실행 가능 |
| 5 | Central과 `project-executor.mjs`: 예산 예약, 기능 협상, 세션 목록, 후속 지시, 취소 | PostgreSQL 테스트와 이전 버전 호환 테스트 |
| 6 | web: 외부 세션 상태, 지원하지 않는 동작, 비용, 정리 오류 표시 | [화면 변경](#화면-변경)의 시안, `AGENTS.md`의 화면 비교 절차, web 테스트, Storybook |
| 7 | NixOS 설정, 운영 문서, 1회 시험 실행 스크립트 | Nix 검사, 가짜 서버로 시험 실행 스크립트 확인. 실제 시험 실행은 별도 승인 후 결과를 기록 |

- 1 → 2 → 3 → 4 → 5 → 6 → 7 순서로 진행한다. 5번의 Central 예산 부분은 2번과 동시에 진행할 수 있다.
- 실제 boat와 OpenRouter 주소는 Central이 예산을 예약하는 작업에만 쓴다. 로컬에서 바로 만든 작업은 거부한다.
- 배포할 때는 Central을 먼저, service와 executor를 그다음에 올린다. 되돌리기 전에는 외부 세션을 모두 끝내거나 취소한다.
- Amp와 Claude는 boat 시험 실행 후 별도 설계 확인을 거친다. Amp는 삭제 권한, Claude는 상태 조회와 중지 방법이 먼저 필요하다.

## 결정할 사항

| 번호 | 결정 | 추천 | 다른 선택과 차이 |
| --- | --- | --- | --- |
| 1 | 연결 위치 | project service의 구현 역할 | Central 직접 호출은 executor 없이 동작하지만 적용과 검사 절차를 새로 만들어야 한다. |
| 2 | 모델 인증 | OpenRouter의 세션별 한도 키 | boat proxy는 키를 숨기지만 문서상 $500 플랜이 필요하고 자동 비용 한도가 없다. 고정 키는 단순하지만 세션별 한도와 폐기가 안 된다. |
| 3 | 코드 범위 | 허용한 프로젝트의 추적 파일 전체, 이력 제외 | 일부 파일만 보내면 노출은 줄지만 빌드와 정확한 tree 검증이 어렵다. |
| 4 | 기본 한도 | 동시 1개, 60분, 모델 $5, 총 예약 $6 | 값을 높이면 큰 작업이 가능하지만 최대 손실도 커진다. |
| 5 | 네트워크 | 모델 서비스만 허용 | registry를 열면 sandbox에서 의존성 설치와 테스트가 쉬워지지만 유출 경로가 늘어난다. |
| 6 | 실패 복구용 디스크 | 결과를 가져올 때까지 유지하고 바로 삭제 | snapshot을 끄면 보관은 줄지만 service 중단 중에 끝난 결과를 잃을 수 있다. |
| 7 | 리뷰 의견 반영 | 새 sandbox에서 자동 수정 한 번 | 같은 sandbox를 이어 쓰면 맥락은 남지만 리뷰 동안 sandbox와 키를 유지해야 한다. |
| 8 | 사용할 Pi 모델 | 시험 실행 전에 선택 | 가격과 데이터 보관 정책이 모델마다 다르다. |

설계 승인은 가짜 서버를 이용한 PR 1~7의 구현까지 포함한다. boat와 OpenRouter 계정 준비, 유료 자원 생성, 실제 시험 실행은 그때 다시 승인받는다.
