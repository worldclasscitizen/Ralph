# 프로젝트에 Ralph 도입하기

## 프로젝트마다 한 번 설정하기

Node.js 22 이상과 첫 커밋이 있는 Git 저장소를 준비합니다. 자세한 설치 순서는 [빠른 시작](getting-started.md)에 있습니다.

```bash
ralph init
ralph auth setup
```

프로젝트 설정과 실행 기록은 `git rev-parse --git-path ralph`가 가리키는 Git 내부 경로에 저장됩니다. 팀원은 같은 저장소를 복제한 뒤 각자의 컴퓨터에서 AI 계정과 사용할 모델을 연결합니다. [인증 정보 저장 위치와 연결 방법](providers/index.md)

## 자연어로 작업 요청하기

```bash
ralph run "내보내기 기능에서 빈 목록일 때의 동작을 확인하고 테스트를 추가해줘"
```

Ralph는 요청에 따라 답변하거나 조사하고, 계획을 저장하거나 추가 정보를 요청할 수 있습니다. 코드를 변경하는 작업은 목표와 범위, 실행 그래프, 검증 기준을 확인한 뒤 시작합니다. 독립 작업은 격리된 Git 작업 공간에서 동시에 실행합니다. [작동 방식](architecture/index.md)

`ralph dashboard --open`을 실행하면 작업별 진행 상황과 결과를 볼 수 있습니다. 작업 중에는 승인된 범위에서 노드 지시를 바꾸거나 일시 정지 후 이어서 실행할 수 있습니다. [대시보드 사용법](dashboard/index.md)

## AI 앱에서 시작하기

```bash
ralph integrations install
```

Codex의 `$ralph`, Claude Code와 Antigravity의 `/ralph`, Gemini CLI의 Ralph 스킬은 동일한 CLI를 호출합니다. 호스트가 전달한 대화 요약을 계획에서 참고하며, 실행 승인은 사용자가 합니다. [호스트 연동과 CLI](reference/cli.md)

## CI와 비대화형 실행

먼저 계획 JSON을 만든 뒤, 사용자가 검토한 정확한 실행 계획을 표준 입력으로 전달합니다. 표준 출력에는 JSON 또는 NDJSON 이벤트가 나오고, 안내와 오류는 표준 오류로 나옵니다.

```bash
printf '%s' "$REQUEST" | ralph plan --project /abs/project --stdin --json
printf '%s' "$APPROVED_PLAN" | ralph run --project /abs/project --plan-stdin --yes --events ndjson
ralph status --project /abs/project --json
```

`--yes`는 이미 승인된 계획에만 사용합니다. 추가 입력이나 복구 확인이 필요하면 CLI가 세션 ID와 확인할 항목을 반환합니다. [CLI 명령어와 종료 코드](reference/cli.md)

## 업데이트와 제거

CLI를 업데이트하려면 `npm update -g @worldclasscitizen/ralph`를 실행하세요. 모델 목록만 갱신할 때는 `ralph catalog status`로 현재 버전을 확인하고, `ralph catalog update`와 `ralph config refresh`를 순서대로 실행합니다. 설치나 연결이 의심될 때는 `ralph doctor`로 진단합니다.

제거할 때는 `ralph integrations uninstall`과 `npm uninstall -g @worldclasscitizen/ralph`를 사용합니다. 실행 기록은 Git 내부 경로에 보관됩니다. 특정 기록을 지우려면 대시보드에서 해당 세션의 삭제 메뉴를 사용하세요. [세션 삭제 범위](dashboard/index.md#run-controls)
