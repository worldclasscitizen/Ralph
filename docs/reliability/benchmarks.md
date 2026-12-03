# Benchmarking

The packaged `ralph-quality-24-v1` suite contains six task types with four difficulty and risk levels each. These are live repository tasks with hidden deterministic checks, not the 24 synthetic Critic unit fixtures.

```bash
ralph benchmark run --repetitions 5
ralph benchmark run --case backend-medium-idempotency --repetitions 5
ralph benchmark report <run-id>
ralph benchmark compare <baseline-id> <candidate-id>
ralph benchmark baseline set <run-id>
ralph benchmark calibrate <run-id> --case <case-id> --repetition 1 --outcome pass --note "human evidence review"
```

Release candidates should use ten repetitions. Beta development uses five by default.

v0.3 runs these cases through the graph planner and the same approval/execution engine as the CLI. Independent tasks can become parallel workers; a validated single-worker fallback remains possible. Use the identical suite, models, budgets and repetitions on the fixed v0.2 checkout for comparison. No such live comparison has been completed for this beta.

The primary metric is **Qualified Success Rate**: Ralph must finish successfully and the hidden verifier must pass. Independent Critic scores remain separate supporting evidence. Sampled human calibration can be attached without replacing deterministic results. Reports also retain Wilson 95% intervals, bootstrap 95% mean intervals, p50/p95 duration, token use, iteration count, and official estimated cost when the provider supplies it.

A cheaper or faster route is accepted automatically only when qualified quality does not regress. Session API cost is a reference estimate from recorded tokens and published standard rates. DeepSeek uses its published peak rate for the reference estimate. Missing usage or rates are listed separately from the priced calls. Subscription limits and account balances are separate.

## Todo app

Run one repeatable Todo workload and retain the project and dashboard session:

```bash
output=$(mktemp -d "$HOME/Downloads/Ralph Todo Benchmark-XXXXXX")
ralph benchmark run --suite todo --case todo-app --repetitions 1 --keep "$output" > "$output/benchmark.json"
```

The source checkout automatically records each benchmark run with results, including failed runs, in `.ralph/benchmark-history/<run-id>.md`. The Markdown records contain the suite version, timestamps, outcomes, available scores, elapsed time, and available model call and API cost figures. The directory is ignored by Git. These records remain available after the corresponding Downloads folders are removed. Keep screenshots, recordings, and generated project files in the Downloads folder for that run.

The Todo and 24-case quality benchmarks are both at `v1`. The version is the `-vN` suffix of the suite name. Before changing a benchmark in a way that affects comparability, report the proposed change, why it is needed, and how it affects comparison with previous runs. Get the maintainer's approval before incrementing the version and preserve the version on historical results.

The benchmark isolates the store and UI, uses its own functional oracle, and checks whether the generated tests fail when independent mutations break adding, completing, or undoing tasks. The integrated UI is verified in Chromium before delivery. Run the benchmark from the Ralph source checkout with its development dependencies and `npx playwright install chromium`.

The graph records elapsed time without a session deadline. The Todo suite keeps its 30-call budget. If Ralph cannot deliver, the retained project and worktrees remain available and the report marks the Todo score as not run. The benchmark grades the delivered project.

The approved benchmark routes use registered subscription models in order (GPT‑6.2 Sol, Opus 5.5, Gemini 4 Neon), followed by configured GLM and DeepSeek APIs. Review tries eligible providers after the provider that implemented the work, then tries an implementing provider in a fresh review call. Worker evidence identifies the actual reviewer and whether it used the same provider. When comparing runs, check whether both used independent review.

After delivery, run the independent desktop and mobile browser checks from the Ralph source checkout. They write screenshots and a report to the provided directory.

```bash
node assets/benchmarks/todo-browser-check.mjs /absolute/output/directory/ralph-bench-todo-app-ID /absolute/report/directory
```
