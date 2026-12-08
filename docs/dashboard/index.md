# Ralph Dashboard

Run `ralph dashboard --open` in a configured Git project. The CLI includes the dashboard and serves it on `127.0.0.1`. Use `ralph dashboard --all --open` to include previously registered local projects.

## Sessions and node details

![Ralph Dashboard graph with two sample sessions and an open node inspector](../public/graph-dashboard.png)

Search or switch sessions in the sidebar. Finished sessions keep their last graph and status. Zoom around the pointer, drag the canvas to pan, or use the fit control. The run menu opens earlier graphs when a revision is available.

Open a node to inspect its assignment, selected model, verification results, playbook usage, reports, and activity the provider reported. The current source also shows short titles in the graph and keeps the full assignment in the inspector. Open **Reports** to read session updates. Click a truncated notification to read its full text.

## Run controls

| Control | Effect |
| --- | --- |
| **Pause** and **Resume** | Pause stops dispatch and asks active work to stop. Resume continues from retained results. A host can submit the same pause with `ralph pause RUN_ID --from-chat`. |
| **Change direction** on a worker | Applies new instructions at a checkpoint within the approved scope. Affected nodes get new generations, and verified independent work can be reused. |
| **Cancel and discard changes** | Stops an undelivered run and removes its temporary worktrees and checkpoint refs. The run history remains. Local Git cleanup cannot reverse external effects. |
| **Delete session** | Deletes the stopped run’s original local records and temporary workspace. The receipt lists provider histories removed using the IDs Ralph saved. Other records may require deletion in the provider or host app. |

A session that ran out of recovery options is **Failed**. **Complete** requires the required nodes and final verification to pass.

### Decisions in the current source checkout

The decision panel asks for approval, missing information, or permission to deliver a verified T3 result. It can present the exact plan and scope, show clarification choices or a text field, or display the final diff for review. Confirming or answering continues in the same session. Final T3 approval is required by policy. Successful lower-risk changes can apply automatically according to that policy.

## Review a session in the current source checkout

Expand the original request on the **Graph** tab. Open **Timeline** for the recorded decisions, invocations, fallback, and recovery in time order. **Node details** shows recorded work and verification evidence alongside predecessor and successor links. **Result** shows the delivered commit and its changed files when available. **Cost** shows prices and usage per recorded call, with separate indicators for calls that lack usage or rates. **Report center** groups notices that need input, incidents, and results.

When a reviewed plan uses Arena, the approval panel shows the candidates and the reason for the selected design. Timeline details link back to the relevant nodes and evidence.

## Usage and limits

![Ralph Dashboard usage page with example model usage and provider quotas](../public/dashboard-usage.png)

Open the session’s **API cost estimate** to see priced calls by connection and model. The estimate uses recorded tokens and supported standard API rates. Calls with missing usage or rates are identified separately. The estimate does not represent a subscription charge or invoice.

Open **Usage & limits** for subscription windows and API balances where providers expose them. The model usage page shows recorded calls, tokens, estimated cost, and response time. The connection list shows catalog models, project routes, and support status. GLM links to Z.ai billing for the account balance. [Provider guide](../providers/index.md)

## Settings

Choose Korean or English, light or dark appearance, and whether to show alerts. The dashboard uses Galmuri11. Korean mode offers **쉬운 한국어**, which uses an available, enabled Codex Luna model to simplify recorded node descriptions and reports. It processes short display text in batches, preserves model IDs and underlying execution evidence, and falls back to the original text when the model is unavailable.

<details>
<summary>Figma concept for an activity timeline</summary>

![Design preview of a dashboard timeline with decisions and recorded activity](../public/dashboard-timeline-preview.png)

This Figma screenshot shows the design used to develop the session timeline. The other screenshots show the running dashboard with example data.

</details>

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
| GET /api/v2/runs/:id/decision | Current approval or clarification, when required (source checkout) |
| POST /api/v2/runs/:id/decision | Approve a reviewed plan, answer a question, or apply a verified T3 result (source checkout) |
| GET /api/v2/providers | Configured connection support status |
| GET /api/v2/metrics | Per-connection/model usage projection |
| GET /api/v2/runs/:id/review | Token-protected projection of activity, calls, results, and evidence (source checkout) |
| GET /api/v2/runs/:id/cost | Estimated API cost for a session, grouped by connection and model |
| GET /api/capacity | Quota windows and API balances when available |
| GET /api/v2/session | Local control token |

SSE uses `event: ralph` and sequence numbers as IDs. `Last-Event-ID` overrides the query cursor. The client first loads a snapshot, then opens the stream from its seq, so reconnects can recover intervening events. Slow streams close when the transport buffer fills; clients reconnect by cursor. Usage projections deduplicate attempt IDs.

Commands include `commandId`, `expectedRevision`, and a type (`pause`, `stop`, `cancel`, `resume`, `approve_final`, `note`, `steer`, `discard`). The optional `source` on `pause` is `dashboard`, `cli`, or `chat`. A `steer` command also includes `nodeId` and `instruction`. Reusing an ID with a different payload returns conflict; the same payload is idempotent. A stale new command returns 409. Commands are submitted as durable files; only the owning supervisor applies execution-state changes.

POST and DELETE require `X-Ralph-Token` from the same-origin session endpoint. Both legacy and v2 handlers check Origin; the server rejects non-loopback Host values. Artifacts are addressed by validated IDs, never arbitrary filesystem paths. Logs are local and may contain project-specific evidence; a control token is not multi-user authentication.

## Verification

`npm run test:e2e` exercises the packaged dashboard in Chromium against disposable Git projects and mock providers. `tests/graph-api.test.ts` covers event cursors, protected writes, duplicate commands, artifact paths, and metrics. To work on the UI, edit `ui/src` and use `npm run build:ui`.
