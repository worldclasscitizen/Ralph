# Ralph test coverage

## Checks being replaced

| Existing check | Behavior the replacement must preserve |
| --- | --- |
| Browser direction change with a simulated command response and graph event | Submit a direction to the selected live node, show that it is waiting for a safe boundary, show the changed instructions and reused nodes from the real event stream, and check the delivered files. |
| Historical-run button check inside the large diff browser test | Keep the check in the dedicated graph history test. Keep keyboard inspection and bounded diff rendering in the large diff test. |
| Mock process planner's file check | Keep the artifact existence requirement and use a verifier that works on each supported OS. |
| Migration assertions on an empty legacy store inside the API suite | Keep dry-run and repeatability checks. Verify backup contents and original files with completed and interrupted legacy runs. |

## What each suite covers

| Service area | Checks |
| --- | --- |
| Request, scope, and approval | `contracts-errors`, `orchestrator`, `graph-interaction`, `integrations`, and the installed CLI smoke flow. Contract shape, review, exact approval, clarification, host installation, and explicit context. |
| Graph compilation and dispatch | `graph` and `graph-execution`. Dependencies, parallel work, overlapping write scopes, budget, and legal status changes. |
| Integration, verification, and recovery | `policy-verifier`, `evaluator`, `graph-recovery`, `graph-execution`, `inspection`, and the operational crash suite. Real Git worktrees, conflict repair, verifier results, checkpoint reuse, and safe delivery. |
| Providers, credentials, and model selection | `provider-setup`, `provider-protocols`, `catalog-router`, `gateway`, `capacity`, `antigravity-capacity`, and `tools`. Signed metadata, configured routes, authentication, errors and retry limits, read/write boundaries, and reported versus unavailable balances. |
| Dashboard transport and explanations | `dashboard`, `graph-api`, `graph-projection`, and `dashboard-explanations`. Project-scoped history, event replay, protected commands, evidence, and cached display text. |
| Dashboard interaction | Playwright. Session groups, graph history, zoom, data packets, keyboard and narrow layout, logs, settings, and usage. Live fixture tests exercise the browser, local HTTP service, event stream, runtime, and Git together. |
| Installation, migration, and release | Package smoke, `migration`, `release`, `benchmark`, catalog audit, and documentation checks. CI installs the same archive across its OS and Node matrix and runs Chromium on Linux. |

The historical Bash template has its own Python and shell checks for its critic, tool harness, dashboard, provider routing, sessions, and Git checkpoints. Keep those with the archived template. Verify migration into the current npm runtime with `tests/migration.test.ts`.

The deterministic suites use test credentials, local Git repositories, and controlled responses. The live release check separately measures a particular provider and environment. Browser tests check behavior and selected layout constraints. Visual comparison, broader browser coverage, and live cross-provider quality, cost, and latency need their own evidence.
