# Capability maturity

The published package is [Ralph 0.4.3](../releases/0.4.3.md). See its [recorded graph trial](evidence/live-functional.json) for the exact tested provider, model, and environment.

| Capability | Evidence and scope |
| --- | --- |
| Request planning | Direct answers, research, plan-only, clarification, and changes. Change execution is tied to the approved plan. |
| Parallel execution | The live trial exercised two isolated workers, integration, and Git delivery. The compiler checks file handoffs and the scheduler coordinates shared resources. |
| Recovery and run controls | Runtime and browser tests cover recovery, pausing, steering, and completed-session history. Uncertain external actions require operator inspection. |
| Provider gateway | Protocol tests cover supported adapters. Packaged live evidence verifies Codex CLI with GPT-6.2 Sol in the recorded environment. |
| Dashboard | Chromium tests cover the packaged graph, node details, usage, and run controls. They also cover approvals, clarification, and the session review panel. |
| Benchmarks | The quality suite and Todo v3 have versioned workloads. Todo v3 includes functional checks, visual evidence, and an interactive usability review. |

Cross-provider differences in quality, time, and cost require comparable runs. [Benchmark guide](../reliability/benchmarks.md) · [Test coverage](test-coverage.md)
