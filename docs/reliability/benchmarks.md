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

Ralph 0.4.7 includes Todo v4 and uses it for the `todo` alias. Build the source checkout with its development dependencies to run the Chromium checks and retain the app, dashboard session, and design evidence.

```bash
output=$(mktemp -d "$HOME/Downloads/Ralph Todo Benchmark-XXXXXX")
node dist/cli.js benchmark run --suite todo-v4 --case todo-app --repetitions 1 --keep "$output" > "$output/benchmark.json"
```

The source checkout records benchmarks in `.ralph/benchmark-history/<run-id>.md`. Todo v4 writes its first record before checking the browser, updates the last phase during execution, and records the cause when a phase fails. A forced process exit leaves the last saved phase. Records include the suite version, outcomes, elapsed time, actual model calls, available scores and estimated API costs. Git ignores the directory. Screenshots, recordings, and generated apps stay in the run's Downloads folder.

Use `--suite todo-v1`, `--suite todo-v2` or `--suite todo-v3` to replay earlier workloads. Compare results within the same benchmark version. For Todo v4 comparisons, use five runs per revision with matching browser, routing, budgets and workloads. Compare success rate, median and longest durations, and estimated cost when the data covers all calls. Get the maintainer's approval before changing comparison conditions and keep the recorded version on historical results.

Todo v4 keeps the original versioned runners and adds three independent Chromium scenarios. A conflicting restore must preserve a single title and allow a later retry. Rejected edits must leave the saved title intact. A simulated storage write failure must leave the input and last saved state available for retry. The date control accepts labels with leading whitespace. The integration review gets a manifest with the commit, browser actions, viewports, seed and image hashes. A Codex image-capable review receives the verified screenshots. Other transports receive the recorded browser evidence. The separate visual reviewer receives all nine captures. A failed post-delivery browser check also prevents a qualified pass, even when the store score is 100.

Todo v4 gives the planner the user goals and asks it to choose the visual concept, layout, typography, color, mobile behavior, and action feedback. Those decisions are saved in the approved plan and in `design-plan.json`. The browser operates visible controls, enters an invalid title and recovers, navigates by keyboard, and checks that a long title is readable on a 320 CSS px screen. A title can wrap or open in a control that reveals the complete text.

An enabled Codex subscription with GPT-6.1 Terra can review the captured screens and the browser's observed actions. The nine Todo v4 images include editing, completion, input errors, recovery, and long titles. The model cites a captured screen for each criterion. Graph success, deterministic checks, visual review, and human observations each have their own results. The API cost estimate covers graph work, including planning and retries, and the visual review has its own usage record.

To compare the same repetition side by side, add `--visual` to the compare command. The standalone HTML labels the screenshots A and B. The CLI returns the run IDs mapped to those labels.

```bash
node dist/cli.js benchmark compare <baseline-id> <candidate-id> --repetition 1 --visual "$HOME/Downloads/todo-comparison.html"
```

To use the real apps, open an anonymous local review with two delivered Todo runs. The first ID is the baseline. Each app starts with its own browser storage. Enter how each task went and any confusion or mistaken clicks before revealing which app is which. Run the command with one ID to inspect a single app. Keep the app artifacts until the review is complete. The human findings remain in `.ralph/benchmark-history/usability/` after you remove the Downloads folders.

```bash
node dist/cli.js benchmark usability <baseline-id> <candidate-id> --repetition 1
```

With a retained run that completed after Ralph repaired an integrated app, use `benchmark usability <run-id> --before-repair` to try its first integrated app and the delivered result. This compares the two versions within that run for human feedback.

The benchmark isolates the store and UI, uses its own functional oracle, and checks whether the generated tests fail when independent mutations break adding, completing, or undoing tasks. The integrated UI is verified in Chromium before delivery. Run the benchmark from the Ralph source checkout with its development dependencies and `npx playwright install chromium`.

The graph records elapsed time without a session deadline. The Todo suite keeps its 30-call budget. If Ralph cannot deliver, the retained project and worktrees remain available and the report marks the Todo score as not run. The benchmark grades the delivered project.

The approved benchmark routes use registered subscription models in order (GPT‑6.2 Sol, Opus 5.5, Gemini 4 Neon), followed by configured GLM and DeepSeek APIs. Review tries eligible providers after the provider that implemented the work, then tries an implementing provider in a fresh review call. Worker evidence identifies the actual reviewer and whether it used the same provider. When comparing runs, check whether both used independent review.

After delivery, run the additional independent v3 browser scenarios from the Ralph source checkout. They write screenshots and a report to the provided directory.

```bash
node assets/benchmarks/todo-browser-v4.mjs /absolute/output/directory/ralph-bench-todo-app-ID /absolute/report/directory --design-captures
```
