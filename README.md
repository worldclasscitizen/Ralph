# Ralph

**A local AI coding harness for work you want to split, verify, and review.**

Ralph reads your Git project and turns a request into a plan you can approve. Independent steps can run in parallel, dependent steps wait for their inputs, and code changes are verified before delivery. The dashboard shows what each node did, which model it used, and what happened when a step needed another attempt.

[한국어](./README.ko.md) · [Quick start](#quick-start) · [Dashboard](#ralph-dashboard) · [0.4.0 release notes](./docs/releases/0.4.0.md)

## When to use Ralph

| Example | What Ralph gives you |
| --- | --- |
| Build a feature with frontend and backend changes | Plan the API dependency, run work with independent inputs in parallel, and verify the combined result. |
| Fix a bug and check for regressions | Set the reproduction and tests as completion criteria, then inspect the recorded checks before accepting the result. |
| Update several parts of a repository | Give workers separate Git worktrees and order steps with overlapping write scopes. |
| Refine a request during a run | Steer a worker within the approved scope and reuse completed results whose inputs still apply. |

Each run ties the approved plan, model assignments, Git changes, and verification evidence to the graph you see in the dashboard.

## Ralph Dashboard

![Ralph Dashboard in English with finished sessions, a four-node execution graph, and the selected node’s checks and report](./docs/public/graph-dashboard.png)

*Screenshot of the running Ralph 0.4.0 dashboard. The example sessions use a mock provider.*

```bash
ralph dashboard --open
ralph dashboard --all --open
```

The first command opens the current Git project's sessions. The second brings together sessions from registered projects on this machine. The dashboard ships with the npm package and listens on `127.0.0.1`.

- **Find and reopen work.** Search the sidebar across running, waiting, and finished sessions. Finished sessions keep their last graph, and earlier versions of a graph are available from the run menu.
- **Follow the graph live.** See dependencies and node states as they update. Drag to pan, scroll to zoom around the pointer, or fit the graph to the canvas.
- **Inspect a node.** Open its task, model, completion criteria, verifier results, reports, and recorded activity. The **Reports** button collects updates and items that need attention across sessions.
- **Manage a run.** Pause from the dashboard or a connected AI chat, then resume with completed nodes intact. Steer active work within the approved scope or cancel before delivery to discard its isolated Git changes.
- **Delete a session.** Remove the run records and temporary work from the sidebar, and see which connected AI records were deleted or need follow-up with the provider.
- **Review model usage.** Open **Usage & limits** to see recorded calls, tokens, and estimated costs where available. Provider connections show catalog entries and models configured for use. Remaining limits or balances depend on what each connection reports.
- **Make it readable.** Switch between light and dark themes and Korean and English. In Korean, **Plain Korean** can use a configured lightweight Codex model to explain tasks and activity in simpler language.

[Dashboard controls and event API](./docs/dashboard/index.md)

## Quick start

Use Node.js 22 or newer, a clean Git repository with an initial commit, and at least one authenticated provider connection.

```bash
npm install -g @worldclasscitizen/ralph@0.4.0
ralph --version
```

In your project directory, configure the providers and models you want Ralph to use, then request a plan.

```bash
ralph init
ralph auth setup
ralph doctor
ralph plan "Improve login accessibility and add tests" --json
```

Review the files, completion criteria, checks, model candidates, and budget in the plan. Copy its `runId`, replace `RUN_ID` below, and start the approved run. Open the dashboard from another terminal to follow it live.

```bash
ralph run --plan RUN_ID --yes
ralph dashboard --open
```

For a guided session, run `ralph run "your request"` to plan and approve in the terminal. [First-run guide](./docs/getting-started.md)

## How Ralph works

1. **Plan and approve.** Ralph gathers local project context, chooses an execution mode, and saves the plan. Read-only requests can use an answer path. Small edits can use one worker. Work with independent inputs can use a graph.
2. **Execute by dependency.** Ready nodes can run together within the run and provider limits. Workers write in separate Git worktrees, and Ralph orders overlapping write scopes. It selects models from the approved candidates based on task requirements, routing policy, and available evidence.
3. **Verify and recover.** Worker iterations use check results and review findings to improve the output. The approved plan determines verification depth. Ralph verifies the integrated changes and can retry or add a repair step within the budget. Uncertain outcomes or changes beyond the approved scope require review.
4. **Deliver and keep the record.** Ralph checks the original Git branch and working tree before delivery. If they changed, Ralph keeps the verified result on a local result branch for inspection. Run history, events, and evidence stay in the project’s Ralph directory, located with `git rev-parse --git-path ralph`.

Cancelling with discard applies to Ralph's isolated Git changes before delivery. External effects, such as writes to a remote service by a project command, require separate handling. [Architecture](./docs/architecture/index.md) · [Recovery](./docs/architecture/recovery.md)

## Providers and model catalog

`ralph auth setup` guides you through CLI sign-in or API credentials according to the connection. Choose the models to use for each connection. CLI and API connections have separate credentials and usage records.

| Connection | Examples |
| --- | --- |
| CLI sign-in | Codex, Claude Code, Gemini CLI, Gemini subscription via Antigravity |
| API key | OpenAI, Anthropic, Google Gemini, DeepSeek, GLM, compatible endpoints |
| Custom process | A local program that implements the Ralph process protocol |

Gemini subscription routes through Antigravity are limited to Gemini models. The signed catalog bundled with 0.4.0 is **v7** and includes GPT-6.2 Sol for the Codex subscription and OpenAI API. Ralph 0.4.0 trusts the new signing key. Update the catalog and check your project’s routes with these commands.

```bash
ralph auth status
ralph catalog status
ralph catalog update
ralph config refresh
```

Catalog entries describe available candidates. Live verification applies to the connection, model, and environment recorded in the evidence.

<!-- provider-verification:start -->
| Connection / model | Support | Verified environment |
|---|---|---|
| codex-builtin / gpt-6.2-sol | verified | codex-cli 0.170.0 · darwin · v26.7.0 · 2026-11-18 |
| Claude Code, Gemini CLI | compatible | Protocol tests; no current live verification |
| OpenAI, Anthropic, Gemini, DeepSeek, GLM APIs | compatible | Protocol tests; no current live verification |
| Gemini subscription (Antigravity) | compatible | Gemini models via the CLI; no packaged verification |
| Other compatible endpoints | compatible | No live verification |
<!-- provider-verification:end -->

[Provider setup and catalog](./docs/providers/index.md) · [0.4.0 live graph trial](./docs/project/evidence/live-functional.json)

## Commands and AI integrations

| Command | Purpose |
| --- | --- |
| `ralph status RUN_ID --watch` | Follow a run in the terminal |
| `ralph graph show RUN_ID --format mermaid` | Export the compiled graph |
| `ralph explain RUN_ID --node NODE_ID` | Inspect one node's result and events |
| `ralph logs RUN_ID --follow` | Follow the durable event log |
| `ralph stop RUN_ID` / `ralph resume RUN_ID` | Pause and continue retained work |
| `ralph usage` | Inspect recorded usage across runs |
| `ralph integrations install` | Install optional host Skills |

Host Skills use the same CLI as a terminal run. A host can pass conversation context explicitly with `--host-context`. For scripted workflows, pass reviewed plan JSON to `ralph run --plan-stdin --yes --events ndjson` and read execution events as they arrive. [CLI and automation reference](./docs/reference/cli.md)

## Development and upgrades

```bash
npm ci
npm run build
npm test
npm run test:e2e
npm run docs:check
npm run smoke
```

The browser suite exercises the packaged dashboard with a mock provider. The smoke test installs the packed CLI in a temporary Git project. The release trial linked above records a real Codex run.

For v0.2 history, start with `ralph migrate --to 0.3 --dry-run` to preview the migration. [Legacy migration](./docs/migration/v0.3.md) · [Release guide](./docs/RELEASING.md)

## License

[MIT](./LICENSE)
