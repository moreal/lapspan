# lapspan 정보 구조 제안

Central 워크스페이스의 화면, 내비게이션, 이름을 하나의 규칙으로 정리하는 제안이다. 승인 전 초안이며 제품 코드는 바꾸지 않았다. 화면 시안은 이 문서를 올린 PR 본문에 있다.

## 요약

- **대상과 범위로 화면을 나눈다.** 대상은 이슈, 에이전트 작업, 연구, 실행 환경, 설정이다. 범위는 모든 프로젝트와 한 프로젝트 두 가지다.
- 프로젝트를 선택하면 `Issues`, `Agent tasks`, `Research`, `Runtime`, `Settings` 다섯 섹션이 항상 같은 자리에 보인다. 넓은 화면에서는 사이드바, 좁은 화면에서는 페이지 위쪽 탭이다.
- 에이전트에게 맡긴 일의 이름을 **task**로 통일한다. 지금은 같은 대상을 task, run, work로 부른다.
- 기존 URL은 모두 유지한다.

## 지금의 문제

| 문제 | 확인한 곳 |
| --- | --- |
| 프로젝트 탭이 서로 다른 것을 섞는다. `List`, `Board`, `Archive`는 이슈를 보는 방식이고 `Insights`, `Research`는 다른 대상이다. | `central-app.tsx`의 `projectIssueViews` |
| `Insights`나 `Research`에 들어가면 그 탭이 사라진다. 다른 섹션으로 가려면 이슈 목록으로 돌아가야 한다. `Research`만 사이드바에도 있다. | `project-insights.tsx`, `research-page.tsx` |
| 이슈 상세에서는 사이드바의 어떤 항목도 현재 위치로 표시되지 않는다. | `projectNavigationItems` |
| 사이드바의 `Devices and workers`는 이름이 같은데 상황에 따라 전체 현황 또는 프로젝트 화면으로 간다. | `workspaceNavigation`의 `runtime()` |
| 설정에 자리가 없다. 모델 설정은 이슈 목록 맨 아래와 `Costs`에서, 이슈 템플릿은 목록 위 버튼에서 들어간다. | `ProjectView` |
| 한 작업을 `Work inbox`와 `All tasks`는 task, `Insights`는 run, 이슈 개요는 `Recent work`로 부른다. `Open run`을 누르면 `Implementation tasks` 화면이 열린다. | 화면 문구 |
| 답을 기다리는 상태의 이름이 `Needs an answer`, `Answer needed`, `Needs input` 세 가지다. | `work-inbox.tsx`, `workspace-task-list.tsx`, `project-insights.tsx` |
| 첫 화면 `Projects`에는 프로젝트 목록이 없고 등록 폼만 있다. 좁은 화면에서는 메뉴를 열어야 프로젝트가 보인다. | `central-app.tsx`의 `!route().project` |

## 개념과 이름

```text
Workspace
├─ Project
│  ├─ Issue                    무엇을 이루려는가
│  │  └─ Task                  에이전트에게 맡긴 요청 하나 (Implementation 또는 Review)
│  │     └─ Attempt            그 요청을 실행한 한 번. 실행 세션 하나와 대응한다
│  │        └─ Event           모델 호출, 도구 사용, 결정
│  ├─ Research session
│  │  └─ Experiment
│  ├─ Runtime                  Project executor, Device와 Worker
│  └─ Settings                 모델과 예산, 이슈 템플릿
└─ Task group                  여러 프로젝트의 implementation task를 묶는다
```

| 화면에 쓰는 이름 | 뜻 | 대신하는 이름 |
| --- | --- | --- |
| Issue | 사람이 정의한 목표와 완료 조건 | |
| Agent task | 이슈에 연결된 구현 또는 리뷰 요청 하나 | run, agent run, work |
| Attempt | task를 실행한 한 번 | rerun과 구분한다. 다시 요청하면 새 task다. |
| Needs an answer | 사람의 답이 있어야 진행되는 상태 | Answer needed, Needs input |
| Runtime | task가 실행되는 환경 | Devices and workers |

- `run` 대신 `task`를 고른 이유는 API(`/v1/tasks`), 받은함, 이슈 화면, 작업 그룹이 이미 task를 쓰기 때문이다. 바꿀 곳이 `Insights`와 비용 화면으로 줄어든다. 이슈와 헷갈리지 않도록 메뉴에서는 `Agent tasks`로 쓴다.
- `session`은 단독으로 쓰지 않는다. `Execution session`, `Research session`, 검토 중인 `Cloud session`이 서로 다른 대상이기 때문이다.
- 로컬 service 화면(`main.tsx`)의 `Run history`와 `DESIGN.md`의 용어는 이번 범위에 넣지 않았다.

## 제안하는 구조

```text
All projects
  Agent tasks [답변 필요 수]    Needs an answer · Queued · All tasks · Groups
  Notifications [읽지 않은 수]
  My issues
  Runtime                      프로젝트별 연결 현황

Projects
  <선택한 프로젝트>
    Issues                     List · Board · Archive · Activity
      └ 이슈 상세              Overview · Activity · Implementation · Reviews
    Agent tasks                All tasks · By feature · Costs
    Research                   Sessions · Conversation · Plan
    Runtime                    Project executor · Devices · Workers
    Settings                   Models and budget · Issue templates
  <다른 프로젝트>
```

규칙은 네 가지다.

1. 같은 이름은 항상 같은 종류의 화면으로 간다. 범위는 어느 그룹 아래에 있는지로 구분하고, 페이지 제목 아래에 프로젝트 이름이나 `All projects`를 적는다.
2. 섹션은 대상이고, 탭은 그 대상을 보는 방식이다.
3. 상세 화면에서도 속한 섹션이 현재 위치로 표시된다.
4. 새 기능은 새 메뉴보다 기존 대상에 먼저 넣는다. 검토 중인 [외부 클라우드 에이전트](https://github.com/moreal/lapspan/pull/1)의 세션 상태는 task 상세에, 세션 표는 프로젝트 `Runtime`에 들어가며 새 메뉴가 필요 없다.

### 화면별 이동

| 지금 | 제안 | URL |
| --- | --- | --- |
| Work inbox | All projects › Agent tasks | 유지 |
| Task groups | All projects › Agent tasks › Groups | 유지 |
| Devices and workers | 범위에 따라 두 개의 Runtime | 유지 |
| Insights › Agent runs | 프로젝트 › Agent tasks › All tasks (기본 탭) | 유지 |
| Insights › Feature map | 프로젝트 › Agent tasks › By feature | 유지 |
| Insights › Costs | 프로젝트 › Agent tasks › Costs | 유지 |
| 목록 아래 Model budget, Model settings | 프로젝트 › Settings › Models and budget. 사용량은 Costs에서도 본다. | 유지 |
| Issue templates 버튼 | 프로젝트 › Settings › Issue templates | 유지 |
| Projects의 등록 폼 | 프로젝트 목록과 접힌 New project | 유지 |

이슈 상세의 네 탭과 `Notifications`는 그대로 둔다. 알림에는 개인 계정이 필요하고 읽지 않은 수를 따로 보여 주므로 `Agent tasks`와 합치지 않았다.

## 비교한 배치

섹션 다섯 개를 어디에 둘지 세 가지로 비교했다. 후보를 떨어뜨리는 기준은 사라지는 경로가 있거나, 이슈·구현 결과·diff·리뷰까지의 조작이 늘어나는 것이다. 첫 방문 기준으로 시작 화면 9개에서 목적지 31개까지의 최소 조작 수를 더했다. 메뉴 열기와 펼치기도 한 번으로 센다.

| 배치 | 넓은 화면 | 좁은 화면 | 사라진 경로 |
| --- | --- | --- | --- |
| 현재 | 580 | 729 | |
| 모든 화면에서 페이지 위쪽 탭 | 570 | 668 | 0 |
| 모든 화면에서 사이드바 | 547 | 762 | 0 |
| **넓으면 사이드바, 좁으면 탭 (추천)** | **547** | **668** | **0** |

- 추천안에서 이슈, 구현 결과, diff, 리뷰까지의 경로는 어느 화면 크기와 방문 조건에서도 길어지지 않는다.
- 탭만 쓰면 넓은 화면의 이슈 상세에서 연구와 실행 환경까지 한 번씩 더 누른다. 사이드바만 쓰면 좁은 화면에서 섹션을 옮길 때마다 메뉴를 열어야 한다.
- 합계는 모든 목적지를 같은 비중으로 센다. 실제 사용 빈도 자료는 없으므로 순위를 가르는 참고값으로만 쓴다.

### 추천안에서 나빠지는 점

- `Task groups`는 메뉴에서 바로 열리지 않고 `Agent tasks`를 거쳐 한 번 더 누른다.
- `By feature`는 기본 탭이 아니게 되어 이슈 목록에서 한 번 더 누른다.
- 이슈 목록에서 이슈 템플릿까지 한 번 더 누른다. 새 이슈 폼의 `Manage templates`는 그대로다.
- 좁은 화면에서는 프로젝트의 `Runtime`에서 전체 현황으로 갈 때 메뉴를 거친다.
- 390px 화면에서 `Agent tasks` 본문이 약 66px 내려간다. 이슈 목록은 위쪽 버튼 두 개가 빠져 첫 이슈의 위치가 거의 같다.

## 구현 순서

1. **프로젝트 섹션**: 사이드바와 좁은 화면 탭, 현재 위치 표시, `Settings` 묶음. 이동 모델과 회귀 테스트를 함께 바꾼다.
2. **모든 프로젝트 범위**: `Agent tasks`에 `Groups`를 넣고 `Runtime` 링크를 고정한다. 첫 화면에 프로젝트 목록을 보여 준다.
3. **이름 통일**: run과 상태 문구를 바꾸고 `web/DESIGN.md`에 용어를 기록한다.

각 단계는 따로 배포할 수 있고 URL과 API를 바꾸지 않는다. 회귀 테스트로 다음을 고정한다.

- 모든 프로젝트 화면에서 다섯 섹션까지 넓은 화면은 한 번, 좁은 화면은 두 번 안에 간다.
- 이슈 목록에서 결과 diff까지의 조작 수가 늘지 않는다.
- 같은 이름의 링크가 프로젝트 선택 여부에 따라 다른 종류의 화면으로 가지 않는다.

## 모델 다시 계산하기

```sh
node web/ia/report.mjs web/ia/candidates/project-sections.json
```

`candidates/project-sections.json`은 제안한 이동 경로다. 현재 구조인 `workspace.json`과 섞지 않는다. 비교하면서 현재 모델에 빠져 있던 링크 네 종류를 `workspace.json`에 추가했다. 이슈 목록에서 모델 설정, `Insights`에서 이슈 목록, 모델 설정에서 이슈 목록, 새 이슈 폼에서 템플릿 관리로 가는 링크다. 위 표의 현재 값은 이 링크를 넣고 계산했다.
