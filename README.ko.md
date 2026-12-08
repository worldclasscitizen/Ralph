<h1 align="center">Ralph</h1>

<p align="center"><strong>요청을 실행 계획과 작업 그래프로 바꾸고, 결과까지 검증하는 로컬 AI 하네스</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@worldclasscitizen/ralph"><img alt="npm" src="https://img.shields.io/npm/v/%40worldclasscitizen%2Fralph?label=npm"></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="./docs/getting-started.md"><img alt="Node.js 22 or later" src="https://img.shields.io/badge/Node.js-22%2B-339933"></a>
</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="#빠른-시작">빠른 시작</a> ·
  <a href="#ralph-대시보드">대시보드</a> ·
  <a href="./docs/README.md">문서</a>
</p>

## 언제 유용한가요?

- **독립적으로 할 수 있는 작업이 여러 개일 때.** 여러 영역에 걸친 기능을 만들 때, 서로 영향을 주지 않는 변경은 동시에 진행하고 통합과 테스트는 필요한 순서대로 실행합니다.
- **여러 AI 공급자를 함께 쓰고 싶을 때.** 구독과 API 키를 함께 연결할 수 있습니다. Ralph는 작업의 성격과 필요한 능력, 사용 가능한 연결을 보고 활성화된 모델 중에서 골라 품질·시간·비용의 균형을 맞출 수 있게 합니다.
- **진행 상황을 확인하고 중간에 방향을 바꿔야 할 때.** 그래프에서 작업별로 진행 상황을 보고, 작업 지시를 조정하거나 실패 후 저장된 지점에서 이어갈 수 있습니다.

## 빠른 시작

### 1. 설치하고 버전 확인하기

Node.js 22 이상에서 Ralph를 설치한 뒤 버전을 확인합니다. 이 문서에서 안내하는 배포판은 **0.4.2**입니다.

```bash
npm install -g @worldclasscitizen/ralph
ralph --version
```

### 2. 프로젝트와 모델 설정하기

커밋이 하나 이상 있고 미커밋 변경이 없는 Git 저장소에서 시작합니다. Ralph를 초기화한 뒤 AI 공급자와 사용할 모델을 골라 주세요. 연결 하나로도 시작할 수 있습니다.

```bash
ralph init
ralph auth setup
```

### 3. 첫 요청 보내기

“이 프로젝트가 무엇을 하는지 설명해줘. 파일은 수정하지 말아줘.” 같은 질문으로 시작해 보세요. 코드 변경까지 보고 싶다면 테스트에서 빠진 예외 상황 하나에 회귀 테스트를 추가해 달라고 요청해 보세요. 변경 작업은 실행 전에 작업 범위와 그래프, 검증 방법을 보여줍니다.

```bash
ralph run "Explain what this project does. Keep it read-only."
```

### 4. 대시보드 열기

먼저 질문에 대한 답변을 확인해 보세요. 변경 작업을 시작한 뒤 같은 화면에서 어느 노드가 실행 중인지 실시간으로 볼 수 있습니다.

```bash
ralph dashboard --open
```

### 5. 실행에 문제가 있으면 진단하기

첫 요청이 시작되지 않았다면 프로젝트 설정과 사용 가능한 AI 연결부터 확인합니다.

```bash
ralph doctor
```

[설치·설정 가이드](./docs/getting-started.md) · [CLI 명령어](./docs/reference/cli.md)

## Ralph의 작동 방식

1. **요청을 이해합니다.** 질문에 답할지, 조사할지, 계획만 만들지, 정보를 더 물을지, 변경을 진행할지 판단합니다. 프로젝트 맥락과 플레이북을 참고해 작업 범위와 필요한 검증을 정합니다.
2. **그래프를 실행합니다.** 모델이 필요한 노드마다 적합한 모델을 고릅니다. 독립적인 작업은 각자의 Git 작업 공간에서 동시에 실행하고, 선행 작업이 통과하면 다음 노드를 실행합니다.
3. **검증하고 반영합니다.** 결과를 검사해 합칩니다. 실패한 작업을 재시도하거나 고치는 동안 이미 검증된 독립 작업은 재사용할 수 있습니다. 승인 범위 안에서 방향을 바꿀 때도 영향을 받는 작업을 중심으로 다시 진행합니다.

[아키텍처](./docs/architecture/index.md) · [검증과 복구](./docs/reliability/verification.md)

## Ralph 대시보드

- **어디까지 진행됐는지 확인합니다.** 실행 중이거나 끝난 세션을 오가며 노드를 열어 사용한 모델, 맡은 작업, 보고와 활동, 검증 결과를 볼 수 있습니다.
- **실행을 제어합니다.** 일시 정지하거나 이어서 실행하고, 승인된 범위에서 노드의 방향을 바꿀 수 있습니다. 종료한 세션도 마지막 그래프가 남습니다.
- **시간과 사용량을 확인합니다.** 세션 소요 시간, 모델별 사용량과 조회 가능한 공급자 한도를 확인할 수 있습니다. 기록된 토큰과 확인 가능한 표준 API 단가가 있으면 API로 썼을 때의 예상 비용을 표시합니다.

![노드 상세가 열린 Ralph 대시보드의 작업 그래프](./docs/public/graph-dashboard.png)

<details>
<summary>모델별 사용량과 공급자 한도</summary>

![호출 수와 공급자별 남은 한도를 보여주는 Ralph 대시보드 사용 내역](./docs/public/dashboard-usage.png)

</details>

실제 대시보드에 예시 세션과 사용량·한도 데이터를 넣어 캡처한 화면입니다.

<details>
<summary>🎨 활동 타임라인 Figma 시안</summary>

![세션의 판단과 활동을 시간순으로 보여주는 Ralph 대시보드 타임라인 Figma 시안](./docs/public/dashboard-timeline-preview.png)

현재 개발본의 활동 타임라인을 구현할 때 참고한 Figma 시안입니다.

</details>

[대시보드 가이드](./docs/dashboard/index.md)

## 공급자와 모델 카탈로그

**Ralph 0.4.2 기본 제공 · 서명된 카탈로그 v0.1 · 2026-12-01 (UTC).** 표는 이 버전에 실린 모델 중 일부입니다. 실제 호출 가능 여부는 연결 방식과 계정 권한, 활성화한 모델에 따라 달라집니다.

| 공급자 | 연결 방식 | 카탈로그 모델 예시 |
| --- | --- | --- |
| OpenAI | Codex CLI 로그인, OpenAI API | GPT-6.2 Astra·Sol. Codex에는 GPT-6.1 Terra도 포함됩니다. |
| Anthropic | Claude Code 로그인, Anthropic API | Claude Opus·Sonnet·Haiku 5.5 |
| Google | Antigravity를 통한 Gemini 구독제, Gemini CLI 로그인, Gemini API | Antigravity의 Gemini 4 Neon·Carbon·Hydrogen. API에는 Gemini 4 Argon도 포함됩니다. |
| DeepSeek | API 키 | DeepSeek V4.1 Flash, V4 Pro |
| Z.ai | GLM API 키 | GLM-5.3, GLM-5.3 Flash, GLM-5.4(Coding Plan) |

`ralph catalog status`에서 적용된 버전과 원격 확인 여부를 볼 수 있습니다. 새 카탈로그가 있으면 `ralph catalog update`로 받은 뒤 `ralph config refresh`로 프로젝트의 모델 선택 경로를 갱신하세요.

<details>
<summary>배포판의 연결별 실행 검증 기록</summary>

0.4.2 배포 시 실제 실행을 검증한 조합은 macOS의 Codex CLI와 GPT-6.2 Sol입니다. 다른 연결은 아래 표의 지원 범위를 참고하세요.

<!-- provider-verification:start -->
| Connection / model | Support | Verified environment |
|---|---|---|
| codex-builtin / gpt-6.2-sol | verified | codex-cli 0.172.0 · darwin · v26.7.0 · 2026-12-03 |
| Claude Code, Gemini CLI | compatible | Protocol tests; no current live verification |
| OpenAI, Anthropic, Gemini, DeepSeek, GLM APIs | compatible | Protocol tests; no current live verification |
| Gemini subscription (Antigravity) | compatible | Gemini models via the CLI; no packaged verification |
| Other compatible endpoints | compatible | No live verification |
<!-- provider-verification:end -->

</details>

[전체 카탈로그와 연결 방법](./docs/providers/index.md) · [0.4.2 실제 실행 기록](./docs/project/evidence/live-functional.json)

## AI 앱과 터미널에서 사용하기

- **AI 앱.** `ralph integrations install`로 선택 사항인 스킬을 설치하고 호스트 앱에 Ralph를 사용해 달라고 요청합니다. 호스트는 `--host-context`로 이전 대화의 요약을 전달할 수 있고, Computer Use를 제공하는 환경에서는 화면 조작이 필요한 작업도 넘길 수 있습니다.
- **터미널.** `ralph plan`으로 실행 전 계획을 저장하고, `ralph status RUN_ID --watch`로 실행 중인 세션을 살펴봅니다. 자동화에서는 검토한 계획 JSON을 `ralph run --plan-stdin --yes --events ndjson`에 전달해 이벤트를 받을 수 있습니다.

[AI 앱 연동과 CLI 명령어](./docs/reference/cli.md)

## 배포판과 개발본

- **npm 배포판.** [Ralph 0.4.2 릴리스 노트](./docs/releases/0.4.2.md)에서 배포된 기능을 확인할 수 있습니다.
- **현재 개발본.** 대시보드에서 실행 타임라인과 최종 반영 파일, 호출별 비용을 볼 수 있습니다. 런타임은 파일 전달과 선행 조건을 검사하고, 필요한 경우에만 검사를 다시 실행하거나 Arena로 설계안을 비교합니다. [Todo v2 벤치마크](./docs/reliability/benchmarks.md)

[소스에서 빌드하고 테스트하기](./START_HERE.md) · [문서 모음](./docs/README.md)
