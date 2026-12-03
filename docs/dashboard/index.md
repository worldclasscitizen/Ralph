# Ralph Dashboard and event API

Run `ralph dashboard --open` inside a configured Git project. The npm package includes the built dashboard, which serves on `127.0.0.1`. Developers can edit `ui/src` and run `npm run build:ui`.

![Ralph Dashboard with two finished sessions and an open node inspector](../public/graph-dashboard.png)

*Ralph 0.4.0 running example sessions with a mock provider.*

## Interaction

Search and switch between running, waiting, and finished sessions in the sidebar. Finished sessions keep their last graph. Use `ralph dashboard --all --open` to include registered local Git projects. Each session's records stay in its originating repository's Git state directory.

Scroll over the graph to zoom around the pointer, drag the background to pan, and use the zoom controls to fit the whole graph. Open **View earlier graphs** (**이전 그래프 보기**) in the run menu to inspect graph history.

Select a node to see its work, model, verification results, reports, and recorded activity. **Reports** (**보고**) collects updates and notices from sessions on the dashboard. **Usage & limits** (**사용량·한도**) shows limits or balances when the provider reports them and opens the detailed model usage and connection list.

Use **Settings** (**설정**) to switch between Korean and English, choose a theme, and turn alerts for reports that need attention on or off. The dashboard bundles the Galmuri11 font.

In **설정 → 쉬운 한국어**, the dashboard uses an available, enabled Codex Luna model to simplify node titles, work descriptions, checks, and activity. It sends short display text in batches and reuses unchanged explanations during the dashboard session. Model IDs, graph instructions, and activity evidence retain their original values. If the model is unavailable, the dashboard displays the original text.

During a run, select a worker and use **방향 변경** to adjust its instructions within the approved scope and completion criteria. Ralph waits for affected work to reach a checkpoint, starts new generations for the affected nodes, and reuses independent completed results. The dashboard lists updated nodes and reused work. If a direction requires broader approval or a worker has exhausted its iteration budget, review a new plan.

In the run menu, **취소하고 변경 되돌리기** stops a run before delivery and removes its isolated worktrees and checkpoint refs while keeping the execution history. **안전하게 중지** keeps partial work for resumption. Discard applies to Ralph's local Git workspaces. External effects depend on what the project and provider executed.

**일시 정지** stops dispatch and asks active work to stop. A connected AI host can issue `ralph pause RUN_ID --from-chat` for the same run. **이어서 실행** starts the remaining work from saved results. A run that ends unsuccessfully is marked **실패**. **완료** requires every required node and the final verification to succeed.

Open a session's sidebar menu and select **세션 삭제** to remove its original records and temporary workspace. The receipt reports which connected AI histories Ralph could delete by their saved IDs. Host app conversations and provider-managed records may require a separate action in the provider's app.

## HTTP v2

| Method and path | Response |
|---|---|
| GET /api/v2/runs?offset=0&limit=30 | Paginated runs, total and project name |
| GET /api/v2/runs/:id | Projection with last applied seq |
| DELETE /api/v2/runs/:id | Removes one stopped session and reports per-connection history deletion |
| GET /api/v2/runs/:id?revision=1 | Historical projection |
| GET /api/v2/runs/:id/graph?revision=1 | Graph revision |
| GET /api/v2/runs/:id/nodes/:nodeId?revision=1 | Node generation and events |
| GET /api/v2/runs/:id/events?after=42 | SSE events after seq 42 |
| GET /api/v2/runs/:id/artifacts/:sha256 | Integrity-checked sanitized artifact |
| POST /api/v2/runs/:id/explanations | Display explanations for a small batch of text |
| POST /api/v2/runs/:id/commands | Idempotent command submission |
| GET /api/v2/runs/:id/decision | Current approval or clarification, when required |
| POST /api/v2/runs/:id/decision | Approve the reviewed plan, answer a question, or apply a verified T3 result |
| GET /api/v2/providers | Configured connection support status |
| GET /api/v2/metrics | Per-connection/model usage projection |
| GET /api/v2/session | Local control token |

SSE uses `event: ralph` and sequence numbers as IDs. `Last-Event-ID` overrides the query cursor. The client first loads a snapshot, then opens the stream from its seq, so reconnects can recover intervening events. Slow streams close when the transport buffer fills; clients reconnect by cursor. Usage projections deduplicate attempt IDs.

Commands include `commandId`, `expectedRevision`, and a type (`pause`, `stop`, `cancel`, `resume`, `approve_final`, `note`, `steer`, `discard`). The optional `source` on `pause` is `dashboard`, `cli`, or `chat`. A `steer` command also includes `nodeId` and `instruction`. Reusing an ID with a different payload returns conflict; the same payload is idempotent. A stale new command returns 409. Commands are submitted as durable files; only the owning supervisor applies execution-state changes.

The confirmation panel opens for a decision on the current run. Initial and final approvals are tied to the reviewed plan or result. A clarification can include ordered choices or a written answer and continues planning in the same session. A verified T3 result requires final approval. Other successful changes are applied automatically.

POST and DELETE require `X-Ralph-Token` from the same-origin session endpoint. Both legacy and v2 handlers check Origin; the server rejects non-loopback Host values. Artifacts are addressed by validated IDs, never arbitrary filesystem paths. Logs are local and may contain project-specific evidence; a control token is not multi-user authentication.

## Verification

`npm run test:e2e` starts a mock-provider run in a temporary Git project, then exercises the real packaged dashboard with Chromium. `tests/graph-api.test.ts` verifies SSE cursors, protected writes, duplicate commands, artifact path rejection and metrics. Screenshots under `test-results` are generated evidence, not hand-drawn mockups.
