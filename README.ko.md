# Ralph

**AI가 코딩 작업을 나눠서 실행하고, 검증 결과까지 보여주는 로컬 하네스입니다.**

Ralph는 Git 프로젝트를 읽고 요청을 검토 가능한 계획으로 바꿉니다. 서로 독립적인 작업은 동시에 실행할 수 있고, 앞 작업의 결과가 필요한 작업은 순서를 지킵니다. 변경을 반영하기 전에 결과를 검증하고, 대시보드에서 각 노드가 한 일과 사용 모델, 재시도 결과를 확인할 수 있습니다.

[English](./README.md) · [빠른 시작](#빠른-시작) · [대시보드](#ralph-대시보드) · [0.4.1 변경 사항](./docs/releases/0.4.1.md#한국어)

## 언제 유용한가요?

| 예시 | Ralph로 할 수 있는 일 |
| --- | --- |
| 프론트엔드와 백엔드를 함께 수정할 때 | API 의존 관계를 먼저 잡고, 독립적인 작업을 병렬로 실행한 뒤 합친 결과를 검증합니다. |
| 버그를 고치고 같은 문제가 다시 생기지 않는지 확인할 때 | 재현 조건과 테스트를 완료 기준에 넣고, 결과를 반영하기 전에 실제 검사 기록을 확인합니다. |
| 저장소의 여러 부분을 한꺼번에 바꿀 때 | 각 작업을 별도 Git 작업 공간에서 실행하고, 수정 범위가 겹치는 작업은 순서를 정해 처리합니다. |
| 진행 중에 요구사항을 다듬을 때 | 승인한 범위 안에서 작업 방향을 바꾸고, 영향을 받지 않은 완료 작업은 그대로 재사용합니다. |

어떤 계획이 승인됐고 무엇이 실제로 실행됐는지, 어떤 검사로 결과를 확인했는지 한 세션의 그래프에서 추적할 수 있습니다.

## Ralph 대시보드

![완료된 세션 목록과 네 개 노드의 실행 그래프, 선택한 노드의 검사와 보고가 열린 Ralph 대시보드의 한국어 다크 모드](./docs/public/graph-dashboard-ko.png)

*Ralph 0.4.0 대시보드를 실행해 직접 촬영했습니다. 예시 세션에는 테스트용 공급자를 사용했습니다.*

```bash
ralph dashboard --open
ralph dashboard --all --open
```

첫 명령은 현재 Git 프로젝트의 세션을 열고, 두 번째는 이 컴퓨터에 등록된 프로젝트의 세션을 한곳에 모아 보여줍니다. 대시보드는 npm 패키지에 포함되어 있고 `127.0.0.1`에서 열립니다.

- **세션 찾아보기.** 사이드바에서 실행 중, 대기 중, 종료된 세션을 찾아 열 수 있습니다. 끝난 세션은 마지막 그래프를 유지하고, 실행 메뉴에서 이전 그래프도 볼 수 있습니다.
- **그래프 따라가기.** 노드 사이의 연결과 진행 상태를 실시간으로 봅니다. 드래그로 이동하고, 마우스가 놓인 지점을 기준으로 확대·축소하거나 전체 그래프를 화면에 맞출 수 있습니다.
- **노드 자세히 보기.** 노드를 눌러 맡은 일, 모델, 완료 기준, 검사 결과, 보고와 활동 기록을 확인합니다. 상단 **보고** 버튼에서는 여러 세션에서 올라온 소식과 확인할 내용을 모아 봅니다.
- **작업 제어하기.** 대시보드나 Ralph가 연결된 AI 채팅에서 작업을 일시 정지하고, 완료된 노드를 재사용해 이어갈 수 있습니다. 승인 범위 안에서 작업 방향을 바꾸거나, 결과를 반영하기 전에 취소하고 격리된 Git 변경을 되돌릴 수 있습니다.
- **세션 지우기.** 사이드바의 더보기에서 Ralph 실행 기록과 임시 작업 파일을 삭제합니다. 삭제할 수 있는 AI 기록도 함께 지우며, 연결별 결과를 확인할 수 있습니다.
- **사용량 확인하기.** **사용량·한도**에서 모델별 호출, 토큰, 제공되는 경우 예상 비용을 확인합니다. 연결별로 카탈로그에 등록된 모델과 실행에 설정한 모델을 볼 수 있습니다. 남은 한도나 잔액은 각 연결이 제공하는 범위에서 표시합니다.
- **보기 편하게 설정하기.** 라이트·다크 모드와 한국어·영어를 바꿀 수 있습니다. 한국어의 **쉬운 한국어** 설정을 켜면, 연결된 Codex 경량 모델이 작업 설명과 활동을 이해하기 쉬운 말로 풀어줍니다.

[대시보드 조작과 이벤트 API](./docs/dashboard/index.md)

## 빠른 시작

Node.js 22 이상, 첫 커밋이 있고 미반영 변경이 없는 Git 저장소, 인증된 AI 연결 하나 이상이 필요합니다.

```bash
npm install -g @worldclasscitizen/ralph@0.4.1
ralph --version
```

프로젝트 디렉터리에서 사용할 공급자와 모델을 설정한 뒤 계획을 요청합니다.

```bash
ralph init
ralph auth setup
ralph doctor
ralph plan "Improve login accessibility and add tests" --json
```

수정할 파일, 완료 기준, 검사 항목, 모델 후보, 실행 한도를 검토합니다. 계획에서 `runId`를 복사해 아래 `RUN_ID`를 바꾸고 실행하세요. 다른 터미널에서 대시보드를 열면 작업이 진행되는 모습을 볼 수 있습니다.

```bash
ralph run --plan RUN_ID --yes
ralph dashboard --open
```

`ralph run "작업 요청"`을 실행하면 터미널에서 계획과 승인을 이어서 진행할 수 있습니다. [첫 실행 가이드](./docs/getting-started.md)

## Ralph의 작동 방식

1. **계획하고 승인합니다.** 프로젝트 맥락을 읽고 실행 형태를 선택해 계획을 저장합니다. 읽기 전용 요청은 답변으로, 작은 수정은 단일 작업자로, 여러 갈래로 나눌 수 있는 작업은 그래프로 진행할 수 있습니다.
2. **작업 순서에 따라 실행합니다.** 바로 시작할 수 있는 작업은 실행 한도와 공급자 한도 안에서 병렬로 진행합니다. 작업자는 별도의 Git 작업 공간에서 수정하고, 수정 범위가 겹치는 작업은 순서를 정합니다. 작업의 요구사항과 배정 규칙, 확보된 검증 근거에 따라 승인된 후보 중 모델을 고릅니다.
3. **검증하고 복구합니다.** 작업자는 검사 결과와 리뷰에서 찾은 문제를 다음 시도에 반영합니다. 검증의 깊이는 승인한 계획에 따릅니다. Ralph는 합친 변경을 다시 검증하고, 허용된 한도 안에서 재시도하거나 복구 작업을 추가할 수 있습니다. 결과가 불확실하거나 승인 범위를 바꿔야 할 때는 확인을 요청합니다.
4. **결과를 반영하고 기록을 남깁니다.** 반영 전에 원래 Git 브랜치와 작업 공간을 확인합니다. 그사이에 바뀐 부분이 있으면, 검증된 결과를 별도의 로컬 브랜치에 남겨 검토할 수 있게 합니다. 실행 이력·이벤트·근거는 프로젝트의 `git rev-parse --git-path ralph` 위치에 보관합니다.

취소할 때 되돌릴 수 있는 범위는 반영 전 Ralph가 격리해 둔 Git 변경입니다. 프로젝트 명령이 외부 서비스에 쓴 데이터 등은 그 서비스에서 별도로 처리해야 합니다. [아키텍처](./docs/architecture/index.md) · [복구 절차](./docs/architecture/recovery.md)

## 공급자와 모델 카탈로그

`ralph auth setup`에서 연결에 맞는 CLI 로그인이나 API 키를 설정하고, 각 연결에서 사용할 모델을 고릅니다. CLI와 API는 인증과 사용량이 별도로 관리됩니다.

| 연결 방식 | 예시 |
| --- | --- |
| CLI 로그인 | Codex, Claude Code, Gemini CLI, Antigravity를 통한 Gemini 구독제 |
| API 키 | OpenAI, Anthropic, Google Gemini, DeepSeek, GLM, 호환 API |
| 사용자 지정 실행 프로그램 | Ralph의 프로세스 규약을 구현한 로컬 프로그램 |

Antigravity를 통한 Gemini 구독제 경로에서는 Gemini 모델을 사용합니다. Ralph 0.4.1의 서명 카탈로그 **v0.1**에는 GPT-6.2 Astra와 Gemini 4가 포함됩니다. 카탈로그는 Ralph의 메이저 번호와 별도의 갱신 번호를 사용합니다. 아래 명령으로 카탈로그와 프로젝트 모델 후보를 갱신할 수 있습니다.

```bash
ralph auth status
ralph catalog status
ralph catalog update
ralph config refresh
```

카탈로그는 선택 가능한 모델 후보를 보여줍니다. 실제 실행 검증은 표에 기록된 연결·모델·환경에 적용됩니다.

<details>
<summary>연결별 실행 검증 기록</summary>

<!-- provider-verification:start -->
| Connection / model | Support | Verified environment |
|---|---|---|
| codex-builtin / gpt-6.2-sol | verified | codex-cli 0.172.0 · darwin · v26.7.0 · 2026-12-01 |
| Claude Code, Gemini CLI | compatible | Protocol tests; no current live verification |
| OpenAI, Anthropic, Gemini, DeepSeek, GLM APIs | compatible | Protocol tests; no current live verification |
| Gemini subscription (Antigravity) | compatible | Gemini models via the CLI; no packaged verification |
| Other compatible endpoints | compatible | No live verification |
<!-- provider-verification:end -->

</details>

[공급자 설정과 카탈로그](./docs/providers/index.md) · [0.4.1 실제 그래프 실행 기록](./docs/project/evidence/live-functional.json)

## 명령과 AI 앱 연동

| 명령 | 할 수 있는 일 |
| --- | --- |
| `ralph status RUN_ID --watch` | 터미널에서 실행 상태 보기 |
| `ralph graph show RUN_ID --format mermaid` | 실행 그래프를 Mermaid 형식으로 내보내기 |
| `ralph explain RUN_ID --node NODE_ID` | 노드 하나의 결과와 이벤트 확인하기 |
| `ralph logs RUN_ID --follow` | 저장된 이벤트를 실시간으로 따라가기 |
| `ralph pause RUN_ID` / `ralph resume RUN_ID` | 일시 정지하고 저장된 진행 상태에서 이어가기 |
| `ralph usage` | 세션에 기록된 사용량 확인하기 |
| `ralph integrations install` | AI 앱 연동용 Skill 설치하기 |

AI 앱의 Skill도 터미널과 같은 Ralph CLI를 사용합니다. 앱에서 `--host-context`로 대화 맥락을 명시적으로 전달할 수 있습니다. 자동화할 때는 검토한 계획 JSON을 `ralph run --plan-stdin --yes --events ndjson`의 표준 입력으로 전달하고, 실행 이벤트를 읽을 수 있습니다. [CLI와 자동화 명령](./docs/reference/cli.md)

## 개발과 업그레이드

```bash
npm ci
npm run build
npm test
npm run test:e2e
npm run docs:check
npm run smoke
```

브라우저 테스트는 테스트용 공급자로 패키지에 포함된 대시보드를 실행합니다. 설치 테스트는 임시 Git 프로젝트에 패키지를 설치해 CLI를 확인합니다. 위의 실제 그래프 실행 기록에서는 Codex로 검증한 과정을 볼 수 있습니다.

v0.2 실행 이력을 옮기려면 `ralph migrate --to 0.3 --dry-run`으로 미리 확인하세요. [이전 버전 마이그레이션](./docs/migration/v0.3.md) · [배포 가이드](./docs/RELEASING.md)

## 라이선스

[MIT](./LICENSE)
