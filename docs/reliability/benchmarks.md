# Benchmarking

The packaged `ralph-quality-24-v1` suite contains six task types with four difficulty and risk levels each. These are live repository tasks with hidden deterministic checks.

```bash
ralph benchmark run --repetitions 5
ralph benchmark run --case backend-medium-idempotency --repetitions 5
ralph benchmark report <run-id>
ralph benchmark compare <baseline-id> <candidate-id>
ralph benchmark baseline set <run-id>
ralph benchmark calibrate <run-id> --case <case-id> --repetition 1 --outcome pass --note "human evidence review"
```

Use ten repetitions for candidate release comparisons and five for development comparisons.

The suite uses the graph planner and the same execution engine as the CLI. Independent tasks can become parallel workers when the plan validates. Use the same suite version, models, budgets, and repetitions when comparing runs.

The primary metric is **Qualified Success Rate**: Ralph must finish successfully and the hidden verifier must pass. Independent Critic scores remain separate supporting evidence. Sampled human calibration can be attached without replacing deterministic results. Reports also retain Wilson 95% intervals, bootstrap 95% mean intervals, p50/p95 duration, token use, iteration count, and official estimated cost when the provider supplies it.

A cheaper or faster route is accepted automatically only when qualified quality does not regress. Session API cost is a reference estimate from recorded tokens and published standard rates. DeepSeek uses its published peak rate for the reference estimate. Missing usage or rates are listed separately from the priced calls. Subscription limits and account balances are separate.

For a workflow comparison, repeat the same cases on both revisions. Compare pairs by case and repetition. The `costComparison` report checks the recorded workload and settings, includes planning and retries in model usage, and reports uncertainty in the cost deltas. It identifies the metrics that improved and checks model use for each low-difficulty case. API cost is compared only with complete estimates on the same pricing basis. Older reports still show their available measurements.

For an opt-in Arena comparison, use the same custom suite with and without `--arena`. The flag applies to its T2 and T3 cases. Custom bug and performance cases can specify a `playbook` and a `playbookProof` with the command and expected symptom or metric direction. These options let the operator evaluate workflow changes with fixed fixtures and checks.

## Todo app

The 0.4.2 package includes Todo v1. The current source checkout also includes Todo v2 and makes it the default for the `todo` alias. Build the checkout and run this command with its CLI to retain the project, dashboard session, and design evidence.

```bash
output=$(mktemp -d "$HOME/Downloads/Ralph Todo Benchmark-XXXXXX")
ralph benchmark run --suite todo-v2 --case todo-app --repetitions 1 --keep "$output" > "$output/benchmark.json"
```

The source checkout automatically records each benchmark run with results, including failed runs, in `.ralph/benchmark-history/<run-id>.md`. The Markdown records contain the suite version, timestamps, outcomes, available scores, elapsed time, and available model call and API cost figures. The directory is ignored by Git. These records remain available after the corresponding Downloads folders are removed. Keep screenshots, recordings, and generated project files in the Downloads folder for that run.

Use `--suite todo-v1` to replay the original design brief and checks. The 24-case quality suite remains at v1. Compare results within the same benchmark version. Get the maintainer's approval before changing conditions that affect comparability and keep the recorded version on historical results.

Todo v2 gives the planner the user goals and asks it to choose the visual concept, layout, typography, color, mobile behavior, and action feedback. Those decisions are saved in the approved plan and in `design-plan.json`. Browser checks exercise real visible controls and permit accessible button groups, tabs, radio groups, or selects for the status filter.

The functional oracle and visual score are reported separately. Each delivered v2 app is captured from the top of the full page at fixed desktop and mobile viewport sizes with empty, populated, and undo states. An enabled Codex subscription with GPT-6.1 Terra can review the six anonymized screenshots against the fixed visual rubric. The report retains the reviewer, criterion scores, and evidence. Captures remain available when the visual reviewer is unavailable. Graph runtime and model calls report the execution workload, while the visual review has its own usage record.

To compare the same repetition side by side, add `--visual` to the compare command. The standalone HTML labels the screenshots A and B. The CLI returns the run IDs mapped to those labels.

```bash
ralph benchmark compare <baseline-id> <candidate-id> --repetition 1 --visual "$HOME/Downloads/todo-comparison.html"
```

The benchmark isolates the store and UI, uses its own functional oracle, and checks whether the generated tests fail when independent mutations break adding, completing, or undoing tasks. The integrated UI is verified in Chromium before delivery. Run the benchmark from the Ralph source checkout with its development dependencies and `npx playwright install chromium`.

The graph records elapsed time without a session deadline. The Todo suite keeps its 30-call budget. If Ralph cannot deliver, the retained project and worktrees remain available and the report marks the Todo score as not run. The benchmark grades the delivered project.

The approved benchmark routes use registered subscription models in order (GPT‑6.2 Sol, Opus 5.5, Gemini 4 Neon), followed by configured GLM and DeepSeek APIs. Review tries eligible providers after the provider that implemented the work, then tries an implementing provider in a fresh review call. Worker evidence identifies the actual reviewer and whether it used the same provider. When comparing runs, check whether both used independent review.

After delivery, run the independent desktop and mobile browser checks from the Ralph source checkout. They write screenshots and a report to the provided directory.

```bash
node assets/benchmarks/todo-browser-check.mjs /absolute/output/directory/ralph-bench-todo-app-ID /absolute/report/directory --v2
```
