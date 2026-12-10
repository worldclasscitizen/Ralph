# Ralph test coverage

## What each suite covers

| Service area | Checks |
| --- | --- |
| Request, scope, and approval | `request-planning`, `contracts-errors`, `orchestrator`, `graph-interaction`, `integrations`, and CLI smoke. Intent, exact approval, clarification, plan-only requests, scriptable host context, and Arena candidate selection. |
| Graph compilation and dispatch | `graph` and `graph-execution`. Dependencies, parallel work, verified file handoffs, shared-resource conflicts, prerequisite checks and resumption, overlapping write scopes, budgets, and legal status changes. |
| Integration, verification, and recovery | `policy-verifier`, `evaluator`, `graph-recovery`, `graph-execution`, `inspection`, and the operational crash suite. Real Git worktrees, conflict repair, structured reviews, unchanged reproduction inputs, premise checks, checkpoint reuse, and safe delivery. |
| Providers, credentials, and model selection | `provider-setup`, `provider-protocols`, `catalog-router`, `gateway`, `capacity`, `antigravity-capacity`, and `tools`. Signed metadata, configured routes, authentication, errors and retry limits, read/write boundaries, and reported versus unavailable balances. |
| Dashboard transport and explanations | `dashboard`, `graph-api`, `graph-projection`, and `dashboard-explanations`. Project-scoped history, event replay, protected commands, evidence, and cached display text. |
| Dashboard interaction | Playwright. Session history, zoom, data packets, settings, usage, exact-plan approval, Arena evidence, timeline, delivered paths, per-call costs, and verified T3 delivery. Live fixture tests exercise the browser, local HTTP service, event stream, runtime, and Git together. |
| Installation, migration, and release | Package smoke, `migration`, `release`, `benchmark`, `todo-policy`, catalog audit, and documentation checks. Benchmark tests cover paired conditions and partial telemetry. CI installs the same archive across its OS and Node matrix and runs Chromium on Linux. |

The historical Bash template has its own Python and shell checks for its critic, tool harness, dashboard, provider routing, sessions, and Git checkpoints. Keep those with the archived template. Verify migration into the current npm runtime with `tests/migration.test.ts`.

The deterministic suites use test credentials, local Git repositories, and controlled responses. The live release check separately measures a particular provider and environment. Browser tests check behavior and selected layout constraints. Visual comparison, broader browser coverage, and live cross-provider quality, cost, and latency need their own evidence.
