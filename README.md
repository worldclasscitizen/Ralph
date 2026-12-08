<h1 align="center">Ralph</h1>

<p align="center"><strong>A local AI harness that turns a request into a plan, a graph, and verified work.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@worldclasscitizen/ralph"><img alt="npm" src="https://img.shields.io/npm/v/%40worldclasscitizen%2Fralph?label=npm"></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <a href="./docs/getting-started.md"><img alt="Node.js 22 or later" src="https://img.shields.io/badge/Node.js-22%2B-339933"></a>
</p>

<p align="center">
  <a href="./README.ko.md">한국어</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#ralph-dashboard">Dashboard</a> ·
  <a href="./docs/README.md">Documentation</a>
</p>

## When to use Ralph

- **Independent work can happen in parallel.** For a feature that touches several areas, Ralph can run independent changes at the same time and keep integration and tests in dependency order.
- **You use more than one AI provider.** Connect subscriptions and API keys together. Ralph picks from the models you enable based on the work, capabilities, and available connections, so you can balance quality, speed, and cost.
- **You want a run you can inspect and steer.** Follow the graph, change the direction of a worker, or resume from saved work after a failure.

## Quick start

### 1. Install Ralph

With Node.js 22 or later, install the CLI and check the version. The published release documented here is **0.4.2**.

```bash
npm install -g @worldclasscitizen/ralph
ralph --version
```

### 2. Set up a project

Open a Git repository with at least one commit and a clean working tree. Initialize Ralph, then connect a provider and choose its models. One connection is enough to get started.

```bash
ralph init
ralph auth setup
```

### 3. Try your first request

Start with a read-only question. For a first code change, try asking Ralph to add a regression test for an untested edge case. Ralph will present the scope, proposed graph, and verification checks for review before running the change.

```bash
ralph run "Explain what this project does. Keep it read-only."
```

### 4. Open the dashboard

See the recorded answer, then return here once a change is running to follow its nodes live.

```bash
ralph dashboard --open
```

### 5. Diagnose a setup issue

If the first request cannot start, check what Ralph can see in the project and which provider connections it can use.

```bash
ralph doctor
```

[Setup guide](./docs/getting-started.md) · [CLI reference](./docs/reference/cli.md)

## How Ralph works

1. **Understand the request.** Ralph can answer a question, research a topic, prepare a plan, ask for missing information, or propose a change. Project context and playbooks guide the plan and the checks it needs.
2. **Run the graph.** Ralph chooses a model for each model-driven node, runs independent workers in isolated Git worktrees, and releases dependent tasks when their prerequisites pass.
3. **Verify and deliver.** Ralph checks and integrates the results. It can retry or repair a failed branch while preserving independent work that already passed. If you change a worker’s direction within the approved scope, Ralph can reuse unaffected results.

[Architecture](./docs/architecture/index.md) · [Verification and recovery](./docs/reliability/verification.md)

## Ralph Dashboard

- **Follow the work.** Switch between live and finished sessions. Open any node to see the model used, work assigned, recorded reports and activity, and verification results.
- **Control the run.** Pause, resume, or steer a worker within the approved scope. Finished sessions keep their last graph and can be opened again.
- **Understand usage.** See elapsed time and each session’s estimated API-equivalent cost, alongside model usage and provider quotas where available. Cost estimates use recorded tokens and supported standard API rates.

![Ralph Dashboard session graph with an open node inspector](./docs/public/graph-dashboard.png)

<details>
<summary>Model usage and provider limits</summary>

![Ralph Dashboard usage page showing model calls and provider quotas](./docs/public/dashboard-usage.png)

</details>

The screenshots use the running dashboard with a mock session and example usage and quota values.

<details>
<summary>🎨 Figma preview of the activity timeline</summary>

![Figma design preview of the Ralph Dashboard run activity timeline](./docs/public/dashboard-timeline-preview.png)

This Figma design guided the activity timeline in the current source checkout.

</details>

[Dashboard guide](./docs/dashboard/index.md)

## Providers and model catalog

**Bundled in Ralph 0.4.2 · Signed catalog v0.1 · 2026-12-01 (UTC).** The table shows example models in that snapshot. Connection type, account access, and the models you enable determine what Ralph can run.

| Provider | Connections | Example catalog models |
| --- | --- | --- |
| OpenAI | Codex CLI login, OpenAI API | GPT-6.2 Astra and Sol. Codex also includes GPT-6.1 Terra. |
| Anthropic | Claude Code login, Anthropic API | Claude Opus, Sonnet, and Haiku 5.5 |
| Google | Gemini subscription via Antigravity, Gemini CLI login, Gemini API | Gemini 4 Neon, Carbon, and Hydrogen via Antigravity. The API also lists Gemini 4 Argon. |
| DeepSeek | API key | DeepSeek V4.1 Flash, V4 Pro |
| Z.ai | GLM API key | GLM-5.3, GLM-5.3 Flash, GLM-5.4 (Coding Plan) |

Run `ralph catalog status` to see the active catalog version and whether the remote check succeeded. To pick up a newer signed catalog, run `ralph catalog update` and then `ralph config refresh` to rebuild your project routes.

<details>
<summary>Published execution verification by connection</summary>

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

[Full catalog and connection setup](./docs/providers/index.md) · [0.4.2 live execution evidence](./docs/project/evidence/live-functional.json)

## Using Ralph in an AI app or terminal

- **AI app.** Run `ralph integrations install` to install the optional Skills, then ask your host to use Ralph. The host can pass a conversation summary with `--host-context` and hand off screen-based work when it exposes Computer Use.
- **Terminal.** Use `ralph plan` to save a proposed graph or `ralph status RUN_ID --watch` to follow a run. For scripts, pass reviewed plan JSON to `ralph run --plan-stdin --yes --events ndjson` to consume the event stream.

[Host integration and commands](./docs/reference/cli.md)

## Releases and development

- **Published package.** See what shipped in [Ralph 0.4.2](./docs/releases/0.4.2.md).
- **Current checkout.** Session review adds an activity timeline, delivered files, and per-call costs. The runtime adds verified file handoffs, prerequisite checks, scoped recovery, and optional Arena design comparison. [Todo v2 benchmark](./docs/reliability/benchmarks.md)

[Build and test from source](./START_HERE.md) · [Documentation index](./docs/README.md)
