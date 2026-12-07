# Install and first run

## 1. Install and check the version

Install the CLI with Node.js 22 or later. The published version covered by this guide is [0.4.2](releases/0.4.2.md).

```bash
npm install -g @worldclasscitizen/ralph
ralph --version
```

## 2. Connect a project

Start in a clean Git repository with at least one commit.

```bash
ralph init
ralph auth setup
```

Setup offers each provider’s supported connection methods and lets you choose the models Ralph can use. One connection is sufficient. Existing credentials can also come from environment variables. In a non-interactive host, select the provider and method with flags and pass API keys via `--key-stdin` or `--key-env NAME`. [Provider configuration](providers/index.md)

## 3. Make a request

Start with something read-only.

```bash
ralph run "Explain what this project does. Keep it read-only."
```

To try a change, ask for a small regression test. Ralph presents the scope and proposed checks for approval. You can also save a plan for later review.

```bash
ralph plan "Add a regression test for an untested edge case" --json
```

Review its goal, included and excluded paths, graph, checks, model routes, and budget. After approval, run the exact saved plan.

```bash
ralph run --plan RUN_ID --yes
```

Keep exported plans outside the consumer working tree. Non-interactive hosts can pipe reviewed plan JSON into `ralph run --plan-stdin --yes`. An approved run can continue while the observing terminal is closed. [CLI reference](reference/cli.md)

## 4. Open the dashboard

```bash
ralph dashboard --open
```

The local dashboard shows the run graph and its verification evidence. You can reopen finished sessions and use the run controls while work is active. [Dashboard guide](dashboard/index.md)

## 5. Diagnose a setup issue

```bash
ralph doctor
```

Check the project, provider availability, and configuration before attempting the request again. Use `ralph auth status` for connection details and `ralph catalog status` to see which model catalog is active.

[Project adoption in Korean](ADOPTION.md)
