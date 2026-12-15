# Risk-based verification

Ralph uses four verification tiers:

| Tier | Typical work | Required behavior |
|---|---|---|
| T0 | Documentation and low-risk planning | Artifacts, target checks, contract drift, independent review |
| T1 | Normal code changes | T0 plus project tests, lint, type checks, build, and coverage ratchet when configured |
| T2 | Public API, schema, large refactor | T1 plus isolated worktree re-verification and conditional mutation bite |
| T3 | Authentication, payment, permissions, migration, deletion, secrets | T2 plus mandatory final operator confirmation |

Strong gates are local policy, not a model's opinion:

- **Independent Reviewer:** the Post-Critic is stateless and prefers a provider different from the Worker.
- **Mutation bite:** when implementation and tests changed together, Ralph removes one implementation change in a disposable worktree and expects the tests to fail.
- **Coverage ratchet:** once a baseline exists, line, branch, and function coverage cannot decrease or disappear.
- **Frozen invariant:** registered API, schema, or policy files require an explicit `allow-frozen:<path>` contract constraint.
- **Test tampering:** newly introduced skips, focused-only tests, disabled checks, and threshold neutralization block the run.
- **Contract drift:** changes under the approved `exclude` patterns block the run.

Mutation bite is intentionally conditional. Applying it to unrelated changes would create false failures and waste time without increasing confidence.

```bash
# After a coverage run creates coverage/coverage-summary.json
ralph config coverage capture
ralph config coverage show

# Register API, schema, policy, or golden files that require explicit approval
ralph config invariant add openapi.yaml
ralph config invariant list
```

An approved contract may authorize one frozen change with `allow-frozen:<path>`. Ralph records that exception in the contract hash instead of treating it as an invisible bypass.

## Review and coding conventions

Ralph looks for applicable repository convention documents and patterns in existing code. Small changes can receive the guidance in their worker instructions. Larger changes can add a **Code conventions** node between integration and final verification. That node checks the changed code for material naming, formatting, and structural issues tied to documented rules. Read-only answers skip coding-convention checks. [Architecture](../architecture/index.md)

The current source uses structured review responses where transports support them. Ralph validates the exact required criteria and computes the verdict locally. Critic and adjudicator calls have no Ralph-imposed invocation deadline. Cancellation and the approved attempt and revision budgets still apply. Deterministic check commands and other provider roles keep their own deadlines.

Todo benchmark review prefers a different provider from the implementing worker. The current source can use the implementing provider in a fresh call if the other eligible reviewers are unavailable. The report labels that choice. A retry of review can reuse an unchanged, already verified integrated result. [Benchmark and review policy](benchmarks.md) · [Recovery](../architecture/recovery.md)

## What blocks delivery

Worker and integration reviews use the same finding categories. A confirmed requirement violation, broken behavior or data integrity problem blocks delivery at any score and severity. A missing required observation calls for more evidence. Optional polish affects the rubric score. Critical findings and failed deterministic checks still block delivery. The normal pass threshold is 85.

Reviewers must identify what was expected and observed, cite evidence, and list the affected files when known. Integration review receives the recorded worker reports, input and output commits, and command exit codes alongside the integrated diff and fresh checks. Worker descriptions are claims to check. Ralph never runs commands invented in a review.

For small read-only test files named explicitly in approved check commands and covered by the worker's read permissions, Ralph can supply their committed contents before editing. This applies to up to ten matching test or spec files within an 8 KiB total. Binary files, symlinks and detected secrets are skipped. The review receipt identifies the input commit, file and Git blob. Ralph saves the input receipt before invoking the worker. It establishes which files Ralph read for the worker. An explicit requirement to use a particular tool still requires separate execution evidence.

When the approved checks include `git diff --check`, Ralph also compares the input commit with the saved worker tree and the base commit with the integrated result. This covers newly added files and changes already staged or committed. The evidence records both Git object IDs.

A reviewer reporting missing required evidence must identify an unknown gate or an absent or partial criterion. If every gate passed and every criterion is verified or complete, the response is inconsistent and Ralph requests clarification within the existing provider budget. Suggestions for extra test cases can lower the score. An explicitly required execution or observation still needs direct evidence.
